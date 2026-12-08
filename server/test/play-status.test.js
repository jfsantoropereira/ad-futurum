import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeGame } from '../game.js';
import { landingSites, makeLanding } from '../landing.js';
import { seedSeason0 } from '../season0.js';
import { testTerrain } from '../../shared/sim/terrain.js';
import { root } from './fixture.js';
import { makeDesign } from '../input.js';
import { openStore } from '../storage.js';
import { localSolarTime, SOL_MS, sunAtSite } from '../../shared/marstime.js';
import { SITES } from '../../shared/constants.js';

async function fixture(t, windowDays = 7) {
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(parent, 'adf-play-status-'));
  const store = openStore(dir, windowDays);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const events = [];
  const game = makeGame(store, { emit: (...a) => events.push(a) }, () => 'http://test');
  return { store, game, events };
}

// A landing record as server/landing.js writes it, without planning one.
const box = makeDesign({ format: 'adf/0', name: 'Status box', kind: 'structure', parts: [{ type: 'box', size: [1, 1, 1], material: 'aluminum' }] });
function land(store, player, number, { kept = [], unreached = [], time = Date.now() } = {}) {
  const ship = store.ship(player.id, number);
  store.transaction(() => store.putDesign(player.id, box));
  store.transaction(() => store.recordShips(time, [{ ship_id: ship.id, owner: player, site: ship.site, spot: 4,
    rect: [690, -3510, 810, -3390], things: [{ id: `land-${ship.id}-ship`, design_id: box.id, pos: [750, -3450], heading: 0 }],
    kept, unreached }]));
  return ship;
}

test('world_status says the phase, what happens at close, the next window, the sol and each site\'s hour (A4, A5)', async (t) => {
  const { store, game } = await fixture(t);
  const world = game.world();
  // Every field from before is still there.
  for (const key of ['season', 'window', 'now', 'players', 'ships']) assert.ok(key in world, key);
  assert.equal(world.phase, 'open');
  assert.match(world.landing.at_close, /ships_launch/);
  assert.match(world.landing.at_close, /transit_seconds/);
  assert.equal(world.landing.done, false);
  assert.equal(world.next_window, null);
  assert.match(world.next_window_reason, /only this window/);
  assert.equal(world.sol.length_s, Math.round(SOL_MS) / 1000);
  assert.equal(world.sol.real_time, true);
  assert.ok(world.sol.next_at_ms > Date.parse(world.now) && world.sol.next_at_ms - Date.parse(world.now) <= SOL_MS);
  const now = Date.parse(world.now);
  for (const site of ['jezero', 'korolev']) {
    const clock = world.sites[site], { lat, lon } = SITES[site];
    assert.ok(Math.abs(clock.local_solar_hour - localSolarTime(lon, now)) < 0.01, site);
    assert.equal(clock.day, sunAtSite(lat, lon, now).elevation > 0, site);
    for (const key of ['next_sunrise_at', 'next_sunset_at']) {
      if (clock[key] === null) continue;
      assert.equal(Date.parse(clock[key]), clock[key + '_ms']);
      assert.ok(clock[key + '_ms'] > now && clock[key + '_ms'] <= now + 2 * SOL_MS);
    }
  }
  // Jezero is near the equator: the sun rises and sets every sol, and the next rise follows a night.
  const { next_sunrise_at_ms: rise, next_sunset_at_ms: set } = world.sites.jezero;
  assert.ok(rise && set);
  assert.ok(sunAtSite(SITES.jezero.lat, SITES.jezero.lon, rise - 2000).elevation <= 0);
  assert.ok(sunAtSite(SITES.jezero.lat, SITES.jezero.lon, rise + 2000).elevation > 0);
  assert.ok(sunAtSite(SITES.jezero.lat, SITES.jezero.lon, set + 2000).elevation <= 0);
  assert.equal(store.landingTimeIfSet(world.window.closes_at), null, 'reading the world fixes no landing time');
});

test('world_status phase: closed after the close, landed once the window\'s landing is recorded (A4)', async (t) => {
  const { store, game } = await fixture(t, 0);
  const closesAt = store.world().window.closes_at;
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(game.world().phase, 'closed');
  assert.equal(game.world().landing.time, null);
  const time = store.landingTime(closesAt, Date.now());
  assert.equal(game.world().landing.time_ms, time);
  assert.equal(game.world().landing.time, new Date(time).toISOString());
  store.transaction(() => store.recordLanding(closesAt, { time, landings: [] }, { landed: [], waiting: [], empty: [], kept: [] }));
  const world = game.world();
  assert.equal(world.phase, 'landed');
  assert.equal(world.landing.done, true);
  assert.equal(world.landing.time_ms, time);
});

test('ships_list says whether each ship has landed, when, and its plot (A4)', async (t) => {
  const { store, game } = await fixture(t);
  const player = store.createPlayer('Lister');
  const before = game.ships(player).ships;
  assert.deepEqual(before.map(({ landed, landed_at, plot_id }) => [landed, landed_at, plot_id]), [[false, null, null], [false, null, null], [false, null, null]]);
  const time = Date.parse('2026-12-10T01:21:00.000Z');
  const ship = land(store, player, 2, { time });
  const after = game.ships(player).ships;
  assert.deepEqual(after.map(({ landed }) => landed), [false, true, false]);
  const two = after[1];
  assert.equal(two.landed_at, '2026-12-10T01:21:00.000Z');
  assert.equal(two.landed_at_ms, time);
  assert.equal(two.plot_id, `plot-${ship.id}`);
  assert.equal(two.site, 'jezero');
  for (const key of ['number', 'site', 'mode', 'version', 'pieces', 'created_at']) assert.ok(key in two, key);
});

test('cargo left aboard at landing is shown with its reason in ships_list and manifest_get (N3)', async (t) => {
  const { store, game } = await fixture(t, 0);
  const player = store.createPlayer('Kept');
  const id = store.ship(player.id, 1).id;
  const ship = land(store, player, 1, {
    kept: [{ ship_id: id, design_id: box.id, slot: -1, n: 2, reason: 'no_room' }], unreached: [{ ship_id: id, n: 1 }] });
  const one = game.ships(player).ships[0];
  assert.deepEqual(one.kept, [{ design_id: box.id, name: 'Status box', slot: -1, n: 2, reason: 'no_room', why: 'no room left for it on the 120 m plot' }]);
  assert.deepEqual(one.unreached, [{ n: 1, thing_id: `land-${ship.id}-1` }]);
  assert.equal(one.transit, undefined);
  const manifest = await game.manifest(player, 1);
  assert.equal(manifest.landed, true);
  assert.deepEqual(manifest.kept, one.kept);
  assert.deepEqual(manifest.unreached, one.unreached);
  // Before any landing nothing is listed.
  assert.deepEqual(game.ships(player).ships[1].kept, []);
  assert.equal((await game.manifest(player, 2)).landed, undefined, 'an open manifest reads as before');

  // A ship that stayed in transit when the window landed says why, and what of its hold could not land.
  const two = store.ship(player.id, 2).id, three = store.ship(player.id, 3).id;
  const closesAt = store.world().window.closes_at;
  store.transaction(() => store.recordLanding(closesAt, { time: Date.now(), landings: [] },
    { landed: [ship.id], waiting: [two], empty: [three], kept: [{ ship_id: three, design_id: box.id, slot: -1, n: 1, reason: 'invalid_design' }] }));
  const ships = game.ships(player).ships;
  assert.deepEqual(ships[1].transit, { reason: 'no_free_spot', why: 'no free landing spot left at its site' });
  assert.deepEqual(ships[1].kept, []);
  assert.deepEqual(ships[2].transit, { reason: 'nothing_landable', why: 'nothing in its hold can land' });
  assert.deepEqual(ships[2].kept.map(({ reason, why }) => [reason, why]), [['invalid_design', 'the design fails current validation']]);
  assert.deepEqual((await game.manifest(player, 3)).transit, ships[2].transit);
});

test('a landed ship answers ship_landed to manifest_add, manifest_remove and site_choose, even after the close (B3)', async (t) => {
  const { store, game } = await fixture(t, 0);
  const player = store.createPlayer('Late');
  land(store, player, 1);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(store.manifestIsOpen(), false);
  const landed = { status: 409, message: 'ship_landed', field: 'ship', detail: { ship: 1 } };
  await assert.rejects(() => game.setCargo(player, box.id, { add: 1 }, 'any', 1), landed);
  await assert.rejects(() => game.setCargo(player, box.id, { add: -1 }, 'any', 1), landed);
  await assert.rejects(() => game.setManifestMode(player, 'pallets', 1), landed);
  assert.throws(() => game.chooseSite(player, 'korolev', 1), landed);
  // The same site again is refused too: nothing about a landed ship can be chosen.
  assert.throws(() => game.chooseSite(player, 'jezero', 1), landed);
  // An unlaunched ship in the active salvo stays editable with no global window_closed lockout,
  // and locks with ship_in_transit once launched.
  const loaded = await game.setCargo(player, box.id, { add: 1 }, 'any', 2);
  assert.equal(loaded.items[0].qty, 1);
  await game.launchSalvo(player);
  await assert.rejects(() => game.setCargo(player, box.id, { add: 1 }, 'any', 2), { status: 409, message: 'ship_in_transit', field: 'ship' });
});

test('a ship says where it would land now and where it landed, with the nearest public reactor; sites say how they differ (A6)', async (t) => {
  const { store, game } = await fixture(t);
  seedSeason0(store, path.join(root, 'content/season0'));
  const bank = store.seededDesign('battery-bank.json').id;
  const players = ['First', 'Second', 'Third'].map((name) => store.createPlayer(name));
  for (const player of players) await game.setCargo(player, bank, { add: 1 }, 'any', 1);
  await game.setCargo(players[0], bank, { add: 1 }, 'any', 2);
  game.chooseSite(players[2], 'korolev', 1);

  // The landing's own plan on the same holds gives every ship the spot ships_list expects.
  const plan = makeLanding({ store, world: {}, env: { ADF_LANDING: 'on' }, terrain: { jezero: testTerrain(), korolev: testTerrain() },
    log: { error() {}, log() {} } }).plan(Date.now());
  const planned = new Map(plan.landings.map(({ ship_id, spot, site, rect }) => [ship_id, { spot, site, rect }]));
  assert.equal(planned.size, 4);
  for (const player of players) {
    for (const ship of game.ships(player).ships) {
      const id = store.ship(player.id, ship.number).id, plot = ship.landing_plot;
      if (!planned.has(id)) {
        assert.deepEqual(plot, { status: 'nothing_landable', site: ship.site });
        continue;
      }
      assert.equal(plot.status, 'expected');
      assert.match(plot.note, /if launched now/);
      assert.deepEqual({ spot: plot.spot, site: plot.site, rect: plot.rect }, planned.get(id));
      assert.deepEqual(plot.centre, [(plot.rect[0] + plot.rect[2]) / 2, (plot.rect[1] + plot.rect[3]) / 2]);
      assert.equal(plot.side_m, 120);
      const reactors = landingSites().keepOuts[plot.site].map(({ pos }) => Math.round(Math.hypot(pos[0] - plot.centre[0], pos[1] - plot.centre[1])));
      assert.equal(plot.nearest_public_reactor.distance_m, Math.min(...reactors));
    }
  }

  // Landed: the record's spot and plot.
  const landed = store.ship(players[1].id, 1);
  store.transaction(() => store.recordShips(Date.now(), [{ ...plan.landings.find(({ ship_id }) => ship_id === landed.id), kept: [], unreached: [] }]));
  const plot = game.ships(players[1]).ships[0].landing_plot;
  assert.equal(plot.status, 'landed');
  assert.deepEqual({ spot: plot.spot, site: plot.site, rect: plot.rect }, planned.get(landed.id));
  assert.ok(plot.nearest_public_reactor.distance_m > 0);

  // Sites: where they are, how many spots, where the public reactors stand.
  const { sites } = game.world();
  assert.deepEqual([sites.jezero.name, sites.jezero.lat_deg, sites.korolev.lat_deg], ['Jezero', SITES.jezero.lat, SITES.korolev.lat]);
  for (const site of ['jezero', 'korolev']) {
    assert.equal(sites[site].landing_spots, landingSites().spots[site].length);
    assert.deepEqual(sites[site].public_reactors, landingSites().keepOuts[site].map(({ pos }) => pos));
    assert.equal(sites[site].public_reactor_keep_out_m, 200);
  }
});

test('every ISO time in world_status and ships_list also comes as Unix milliseconds (N8)', async (t) => {
  const { store, game } = await fixture(t);
  const world = game.world();
  assert.equal(world.now_ms, Date.parse(world.now));
  assert.equal(world.window.opens_at_ms, Date.parse(world.window.opens_at));
  assert.equal(world.window.closes_at_ms, Date.parse(world.window.closes_at));
  assert.equal(world.sol.next_at_ms, Date.parse(world.sol.next_at));
  const player = store.createPlayer('Clock');
  land(store, player, 1, { time: Date.parse('2026-12-10T01:21:00.000Z') });
  for (const ship of game.ships(player).ships) {
    assert.equal(ship.created_at_ms, Date.parse(ship.created_at));
    assert.equal(ship.landed_at_ms, ship.landed_at === null ? null : Date.parse(ship.landed_at));
  }
  // Any key ending in _at (or `now`, `time`) that holds text has its _ms twin.
  const check = (value, where) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, v] of Object.entries(value)) {
      if (typeof v === 'string' && (/_at$/.test(key) || key === 'now' || key === 'time') && !Number.isNaN(Date.parse(v))) {
        assert.equal(value[key + '_ms'], Date.parse(v), `${where}.${key}`);
      }
      check(v, `${where}.${key}`);
    }
  };
  check(game.world(), 'world');
  check(game.ships(player), 'ships');
});
