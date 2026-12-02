// What stays aboard after the close (pieces with no room, a design with invalid stats)
// is in the window's summary however the landing was interrupted and restarted: each
// landed ship's record carries its own, and the summary is rebuilt from the records.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DESIGN_STATS_VERSION } from '../../shared/design.js';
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
  const dir = await mkdtemp(path.join(parent, 'adf-kept-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** One ship: a bank, a Pup, more Fold arrays than the plot holds, and a design whose stats are invalid. */
function prepare(dir) {
  const store = openStore(dir, 7);
  seedSeason0(store, path.join(root, 'content/season0'));
  const invalid = store.seededDesign('solar-array.json').id;
  const db = new DatabaseSync(path.join(dir, 'adf.db'));
  db.prepare('UPDATE world SET closes_at = ? WHERE season = 1').run(new Date(CLOSE).toISOString());
  db.prepare('UPDATE design_stats SET stats_json = ? WHERE design_id = ? AND version = ?').run('{"ok":false}', invalid, DESIGN_STATS_VERSION);
  db.close();
  const player = store.createPlayer('Lander');
  const ship = store.ship(player.id, 1).id;
  store.transaction(() => {
    store.setCargo(ship, store.seededDesign('battery-bank.json').id, 0, 1);
    store.setCargo(ship, store.seededDesign('starter-buggy.json').id, 1, 1);
    store.setCargo(ship, store.seededDesign('fold-array.json').id, 2, 100);
    store.setCargo(ship, invalid, 3, 1);
  });
  store.close();
  return { ...player, ship };
}

async function start(dir, clock) {
  const env = { ADF_LANDING: 'on' };
  const store = openStore(dir, 7);
  const landingAt = reserveLanding(store, env, clock.now);
  const world = await makeWorld(store, providers, { mode: 'open', auto: false, now: () => clock.now, areas: new Map(),
    ...(landingAt !== null && { landingAt }) });
  const job = () => makeLanding({ store, world, env, clock: () => clock.now, spots: { jezero: SPOTS, korolev: [] },
    towards: {}, keepOuts: {}, areas: {}, terrain: { jezero: flat, korolev: flat }, log: quiet });
  return { store, world, landingAt, job };
}

function drain(world) { while (world.runTurn()) { /* to the clock */ } }

/** The first run, at the close. `atomic: false` hides the world's own record, as a world without it. */
async function firstRun(dir, { fail = false, atomic = true } = {}) {
  const clock = { now: CLOSE - 1 };
  const { store, world, job } = await start(dir, clock);
  clock.now = CLOSE;
  drain(world);
  if (!atomic) {
    const landShips = world.landShips;
    world.landShips = ({ record, ...input }) => landShips(input);
  }
  if (fail) {
    store.recordLanding = () => { throw new Error('record write interrupted'); };
    assert.throws(() => job().run(), /record write interrupted/);
  }
  const outcome = fail ? null : job().run();
  world.close();
  store.close();
  return outcome;
}

/** The first run in a child SIGKILLed when it would write the window's record. */
function killedRun(dir) {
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
    store.recordLanding = () => process.kill(process.pid, 'SIGKILL');
    makeLanding({ store, world, env, clock: () => now, spots: { jezero: ${JSON.stringify(SPOTS)}, korolev: [] }, towards: {}, keepOuts: {}, areas: {},
      terrain: { jezero: flat, korolev: flat }, log: { log() {}, error() {} } }).run();
    console.log('NOT KILLED');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 120000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}

/** The next start completes the window; its summary as a person reads it. */
async function restart(t, dir) {
  const clock = { now: CLOSE + 5000 };
  const { store, world, landingAt, job } = await start(dir, clock);
  t.after(() => { world.close(); store.close(); });
  clock.now = landingAt;
  drain(world);
  const outcome = job().run();
  assert.equal(outcome.status, 'landed');
  return { outcome, window: store.landingWindow(store.world().window.closes_at), rows: store.landings(), again: job().run() };
}

const pieces = (kept) => kept.map(({ ship_id, ...piece }) => piece);

test('the pieces left aboard are in the summary after a failure, a kill, or a world without its own record', { timeout: 300000 }, async (t) => {
  // The control: one run, nothing interrupted.
  const control = await folder(t);
  const lander = prepare(control);
  const plain = await firstRun(control);
  assert.equal(plain.status, 'landed');
  const kept = pieces(plain.kept);
  assert.ok(kept.some(({ reason }) => reason === 'invalid_design'), 'the invalid design stays aboard');
  assert.ok(kept.filter(({ reason }) => reason === 'no_room').length >= 10, 'Fold arrays beyond the plot stay aboard');
  {
    const store = openStore(control, 7);
    assert.deepEqual(pieces(store.landingWindow(store.world().window.closes_at).kept), kept);
    assert.deepEqual(pieces(store.landings().find(({ ship_id }) => ship_id === lander.ship).kept), kept, 'the ship\'s own record carries them');
    store.close();
  }
  for (const [label, first] of [
    ['a failure after the world recorded the ship in its own transaction', (dir) => firstRun(dir, { fail: true })],
    ['a failure with a world that does not record (restored from the world)', (dir) => firstRun(dir, { fail: true, atomic: false })],
    ['a kill as the window\'s record is written', async (dir) => killedRun(dir)],
  ]) {
    const dir = await folder(t);
    const { ship } = prepare(dir);
    await first(dir);
    const { outcome, window, rows, again } = await restart(t, dir);
    assert.deepEqual(outcome.landed, [ship], label);
    assert.deepEqual(pieces(outcome.kept), kept, `${label}: the summary lists every piece left aboard`);
    assert.deepEqual(pieces(window.kept), kept, `${label}: so does the stored window`);
    assert.deepEqual(pieces(rows.find(({ ship_id }) => ship_id === ship).kept), kept, `${label}: and the ship's record`);
    assert.equal(again.status, 'done');
  }
});
