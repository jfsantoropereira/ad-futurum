// An interrupted landing: the world has committed a ship's plot and things, and the
// landing record was never written (a failure, or a kill, between the two). The next
// run takes the world as the truth: that ship is recorded from what the world holds
// (its plot, its things, the time the world landed it), never from a new plan, and is
// never counted waiting, empty or refused; the others are planned around it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { GRID_LINKS_PER_SHIP } from '../econ/grid.js';
import { makeLanding, reserveLanding } from '../landing.js';
import { seedSeason0 } from '../season0.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { flat } from './world-fixture.js';
import { root } from './fixture.js';

const HOUR = 3600000, START = Date.UTC(2027, 0, 5, 12), CLOSE = START + HOUR;
const providers = new Map([['jezero', flat], ['korolev', flat]]);
const quiet = { log() {}, error() {} };
const SPOTS = [[0, 0], [400, 0]];

async function folder(t) {
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, 'adf-interrupted-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** The window, and `holds` players each with a bank and a Pup in ship 1. */
function prepare(dir, holds) {
  const store = openStore(dir, 7);
  seedSeason0(store, path.join(root, 'content/season0'));
  const db = new DatabaseSync(path.join(dir, 'adf.db'));
  db.prepare('UPDATE world SET closes_at = ? WHERE season = 1').run(new Date(CLOSE).toISOString());
  db.close();
  const players = [];
  for (let i = 0; i < holds; i++) {
    const player = store.createPlayer(`Lander ${i + 1}`);
    const ship = store.ship(player.id, 1).id;
    store.transaction(() => {
      store.setCargo(ship, store.seededDesign('battery-bank.json').id, -1, 1);
      store.setCargo(ship, store.seededDesign('starter-buggy.json').id, -1, 1);
    });
    players.push({ ...player, ship });
  }
  store.close();
  return players;
}

/** Open the store and the world as a start does, at `clock`. */
async function start(dir, clock) {
  const env = { ADF_LANDING: 'on' };
  const store = openStore(dir, 7);
  const landingAt = reserveLanding(store, env, clock.now);
  const world = await makeWorld(store, providers, { mode: 'open', auto: false, now: () => clock.now, areas: new Map(),
    ...(landingAt !== null && { landingAt }) });
  const job = (spots) => makeLanding({ store, world, env, clock: () => clock.now, spots: { jezero: spots, korolev: [] },
    towards: {}, keepOuts: {}, areas: {}, terrain: { jezero: flat, korolev: flat }, log: quiet });
  return { store, world, landingAt, job };
}

function drain(world) { while (world.runTurn()) { /* to the clock */ } }

/** What the world holds for a ship: its plot and its things as written at the landing. */
function worldOf(dir, ship) {
  const db = new DatabaseSync(path.join(dir, 'adf.db'), { readOnly: true });
  try {
    const parcel = JSON.parse(db.prepare('SELECT json FROM world_parcels WHERE id = ?').get('plot-' + ship)?.json ?? 'null');
    const things = db.prepare("SELECT id, design_id FROM things WHERE id LIKE ? ORDER BY id").all(`land-${ship}-%`).map((r) => ({ ...r }));
    return { parcel, things };
  } finally { db.close(); }
}

/** The first run: the world lands, then the record write fails (in this process). */
async function interruptedByFailure(dir, spots) {
  const clock = { now: CLOSE - 1 };
  const { store, world, landingAt, job } = await start(dir, clock);
  assert.equal(landingAt, CLOSE, 'reserved before the close: the close itself');
  clock.now = CLOSE;
  drain(world);
  const planned = [];
  const landShips = world.landShips;
  world.landShips = (input) => { planned.push(...input.landings); return landShips(input); };
  store.recordLanding = () => { throw new Error('record write interrupted'); };
  assert.throws(() => job(spots).run(), /record write interrupted/);
  world.close();
  store.close();
  return planned;
}

/** The first run in a child that is SIGKILLed at the moment the record would be written. */
function interruptedByKill(dir, spots) {
  const url = (file) => pathToFileURL(path.join(root, file)).href;
  const script = `
    import { makeLanding, reserveLanding } from ${JSON.stringify(url('server/landing.js'))};
    import { openStore } from ${JSON.stringify(url('server/storage.js'))};
    import { makeWorld } from ${JSON.stringify(url('server/world.js'))};
    import { flat } from ${JSON.stringify(url('server/test/world-fixture.js'))};
    let now = ${CLOSE - 1};
    const env = { ADF_LANDING: 'on' };
    const store = openStore(${JSON.stringify(dir)}, 7);
    const landingAt = reserveLanding(store, env, now);
    now = landingAt;
    const world = await makeWorld(store, new Map([['jezero', flat], ['korolev', flat]]), { mode: 'open', auto: false, now: () => now, areas: new Map(), landingAt });
    while (world.runTurn()) {}
    const landShips = world.landShips;
    world.landShips = (input) => { const out = landShips(input); console.log(JSON.stringify(input.landings)); return out; };
    store.recordLanding = () => process.kill(process.pid, 'SIGKILL');
    makeLanding({ store, world, env, clock: () => now, spots: { jezero: ${JSON.stringify(spots)}, korolev: [] }, towards: {}, keepOuts: {}, areas: {},
      terrain: { jezero: flat, korolev: flat }, log: { log() {}, error() {} } }).run();
    console.log('NOT KILLED');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 120000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.ok(!child.stdout.includes('NOT KILLED'));
  return JSON.parse(child.stdout.trim().split('\n').at(-1));
}

/** The next start: the world is the truth. `landedFirst` are the ships the world committed in run one. */
async function retryAndCheck(t, dir, players, spots, planned, landedFirst) {
  const held = new Map(landedFirst.map((p) => [p.ship, worldOf(dir, p.ship)]));
  for (const [ship, { parcel, things }] of held) {
    assert.equal(parcel?.id, 'plot-' + ship, 'the world committed the plot');
    assert.ok(things.length >= 3, 'and the ship, the bank and the Pup');
  }
  const clock = { now: CLOSE + 5000 };
  const { store, world, landingAt, job } = await start(dir, clock);
  t.after(() => { world.close(); store.close(); });
  // A world that records the ships in its own transaction has them recorded already;
  // otherwise nothing is, and the retry restores them from the world.
  const atomic = store.landings().length > 0;
  if (atomic) assert.deepEqual(store.landings().map(({ ship_id }) => ship_id).toSorted(), [...held.keys()].toSorted());
  const restored = atomic ? undefined : [...held.keys()].toSorted();
  clock.now = landingAt;
  drain(world);
  const outcome = job(spots).run();
  assert.equal(outcome.status, 'landed');
  assert.deepEqual(outcome.restored, restored);
  for (const [ship, { parcel, things }] of held) {
    const owner = players.find((p) => p.ship === ship);
    assert.ok(outcome.landed.includes(ship), 'the landed ship is reported landed');
    for (const list of [outcome.waiting, outcome.empty, (outcome.refused ?? []).map(({ ship_id }) => ship_id)]) {
      assert.ok(!list.includes(ship), 'never waiting, empty or refused');
    }
    // Recorded from the world: its rect, its things as the world wrote them, its landing time.
    const record = store.landings().find(({ ship_id }) => ship_id === ship);
    assert.deepEqual(record.rect, parcel.rect);
    assert.equal(record.time, parcel.created);
    assert.equal(record.time, CLOSE);
    const centre = [(parcel.rect[0] + parcel.rect[2]) / 2, (parcel.rect[1] + parcel.rect[3]) / 2];
    assert.equal(record.spot, SPOTS.findIndex(([x, z]) => x === centre[0] && z === centre[1]));
    assert.deepEqual(record.things, planned.find(({ ship_id }) => ship_id === ship).things, 'the things the world landed, where it landed them');
    assert.deepEqual(record.things.map(({ id }) => id).toSorted(), things.map(({ id }) => id).toSorted());
    // The owner counts one landed ship and one plot, so the market slots of one
    // (eight links a ship landed, whether the market counts landing records or plots).
    const ships = store.landings().filter(({ account_id, site }) => account_id === owner.id && site === 'jezero').length;
    const plotsOwned = store.stage.parcels('jezero').filter(({ kind, owner: o }) => kind === 'plot' && o.id === owner.id).length;
    assert.equal(ships, 1);
    assert.equal(plotsOwned, 1);
    assert.equal(GRID_LINKS_PER_SHIP * ships, 8);
  }
  // The others were planned around the plots the world holds.
  const plots = store.stage.parcels('jezero').filter(({ id }) => id.startsWith('plot-'));
  assert.equal(new Set(plots.map(({ rect }) => rect.join())).size, plots.length, 'no two plots on one spot');
  for (const other of players.filter((p) => !held.has(p.ship))) {
    assert.deepEqual(outcome.waiting, [other.ship], 'with the field full, the other waits');
    assert.equal(store.landings().filter(({ account_id }) => account_id === other.id).length, 0);
  }
  // Running the job again changes nothing.
  const rows = store.landings(), window = store.landingWindow(store.world().window.closes_at);
  assert.deepEqual(window.restored, restored);
  assert.equal(job(spots).run().status, 'done');
  assert.deepEqual(store.landings(), rows);
  assert.deepEqual(store.stage.parcels('jezero').filter(({ id }) => id.startsWith('plot-')), plots);
}

for (const [label, spots, holds] of [['a spare spot', SPOTS, 1], ['the field full', SPOTS.slice(0, 1), 1],
  ['the field full and another ship waiting', SPOTS.slice(0, 1), 2], ['two ships landed', SPOTS, 2]]) {
  test(`a failure after the world landed and before the record, with ${label}: recorded from the world`, { timeout: 120000 }, async (t) => {
    const dir = await folder(t);
    const players = prepare(dir, holds);
    const planned = await interruptedByFailure(dir, spots);
    await retryAndCheck(t, dir, players, spots, planned, players.slice(0, spots.length));
  });
}

for (const [label, spots] of [['a spare spot', SPOTS], ['the field full', SPOTS.slice(0, 1)]]) {
  test(`a kill after the world landed and before the record, with ${label}: recorded from the world`, { timeout: 180000 }, async (t) => {
    const dir = await folder(t);
    const players = prepare(dir, 1);
    const planned = interruptedByKill(dir, spots);
    await retryAndCheck(t, dir, players, spots, planned, players);
  });
}
