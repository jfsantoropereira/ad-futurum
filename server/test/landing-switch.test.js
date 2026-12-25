// The landing switch in every order against a real world: on or off, the run ending before
// or after the close, a clean stop or a kill, then a last run with the switch on. Whatever
// the order, the ship lands once, the world is never held at a time it cannot apply, and
// the exhibit goes on working after the landing.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import test from 'node:test';
import { makeLanding, reserveLanding } from '../landing.js';
import { seedSeason0 } from '../season0.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { addDesign, flat, forever, make } from './world-fixture.js';
import { root } from './fixture.js';

// (An hour of the test is forty minutes: more than the half hour the engine plans ahead, so the exhibit shows it goes on.)
const HOUR = 2400000, START = Date.UTC(2027, 0, 5, 12), CLOSE = START + 2 * HOUR;
const providers = new Map([['jezero', flat], ['korolev', flat]]);
const quiet = { log() {}, error() {} };

async function scenario(t, runs) {
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, 'adf-switch-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clock = START;
  // The window and one honest hold, set up before any run.
  {
    const store = openStore(dir, 7);
    seedSeason0(store, path.join(root, 'content/season0'));
    const db = new DatabaseSync(path.join(dir, 'adf.db'));
    db.prepare('UPDATE world SET closes_at = ? WHERE season = 1').run(new Date(CLOSE).toISOString());
    db.close();
    const pilot = store.createPlayer('Switch Pilot');
    store.transaction(() => store.setCargo(store.ship(pilot.id, 1).id, store.seededDesign('starter-buggy.json').id, -1, 1));
    store.close();
  }
  const errors = [], log = { ...quiet, error: (...a) => errors.push(a.map(String).join(' ')) };
  let founderMachine = null;
  for (const [i, { on, until, end }] of runs.entries()) {
    const env = on ? { ADF_LANDING: 'on' } : {};
    const store = openStore(dir, 7);
    const landingAt = reserveLanding(store, env, clock);
    const world = await makeWorld(store, providers, { mode: 'open', auto: false, now: () => clock, areas: new Map(),
      ...(landingAt !== null && { landingAt }) });
    if (!founderMachine) {
      // The exhibit, as one FOUNDER machine that waits a minute at a time for ever.
      const design = addDesign(store, store.ensureFounder(), 'starter-buggy.json');
      founderMachine = 'exhibit-machine';
      world.add([make(founderMachine, store.ensureFounder(), design, { time: clock, pos: [5000, 5000], program: forever([{ kind: 'wait', seconds: 60 }]) })], clock);
    }
    const landing = makeLanding({ store, world, env, clock: world.time, spots: { jezero: [[0, 0], [400, 0]], korolev: [] },
      towards: {}, keepOuts: {}, areas: {}, terrain: {}, log });
    for (; clock < until; clock += 30000) {
      while (world.runTurn()) await yieldTurn();
      if (on) {
        try { landing.run(); } catch (error) { log.error(`run ${i}:`, error.message); }
      }
    }
    if (end === 'stop') { world.close(); store.close(); } else store.close();
    clock += 5000;
  }
  const db = new DatabaseSync(path.join(dir, 'adf.db'), { readOnly: true });
  try {
    const window = db.prepare('SELECT * FROM landing_windows').get();
    const time = db.prepare('SELECT time FROM landings').get()?.time;
    const after = db.prepare('SELECT count(*) n FROM site_events WHERE time > ? AND public_json LIKE ?').get(time ?? Infinity, '%exhibit-machine%').n;
    return { window, landings: db.prepare('SELECT count(*) n FROM landings').get().n,
      plots: db.prepare("SELECT count(*) n FROM world_parcels WHERE id LIKE 'plot-%'").get().n, time, after, errors };
  } finally { db.close(); }
}

const cases = [];
for (const on1 of [true, false]) for (const after1 of [false, true]) for (const end1 of ['stop', 'kill'])
  for (const on2 of [true, false]) for (const end2 of ['stop', 'kill']) cases.push({ on1, after1, end1, on2, end2 });

test('the landing switch in every order lands once and never holds the world', { timeout: 600000 }, async (t) => {
  const outcomes = [];
  for (const c of cases) {
    const runs = [
      { on: c.on1, until: c.after1 ? CLOSE + HOUR : CLOSE - HOUR, end: c.end1 },
      { on: c.on2, until: CLOSE + 2 * HOUR, end: c.end2 },
      { on: true, until: CLOSE + 3 * HOUR, end: 'stop' },
    ];
    const out = await scenario(t, runs);
    const label = `${c.on1 ? 'on' : 'off'} to ${c.after1 ? 'after' : 'before'} the close, ${c.end1}; ${c.on2 ? 'on' : 'off'}, ${c.end2}; on`;
    outcomes.push(label);
    assert.ok(out.window, `${label}: the window landed`);
    assert.equal(out.landings, 1, `${label}: one landing`);
    assert.equal(out.plots, 1, `${label}: one plot`);
    assert.ok(out.time >= CLOSE, `${label}: not before the close`);
    assert.ok(out.after > 0, `${label}: the exhibit worked after the landing`);
    assert.deepEqual(out.errors.filter((e) => /landing_late|bad_input/.test(e)), [], `${label}: never refused late`);
  }
  assert.equal(outcomes.length, 32);
});
