import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { marsTime, solStart, sunAtSite } from '../../shared/marstime.js';
import { auditEconomy } from '../econ/audit.js';
import { makeBooks } from '../econ/books.js';
import { makeMarketRuntime } from '../econ/market.js';
import { makeDesign } from '../input.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { PUBLIC_MODEL } from '../world-power.js';
import { EPOCH, flat, harness, make } from './world-fixture.js';

function middayAt(epoch) {
  const start = solStart(marsTime(epoch).sol);
  for (let h = 0; h < 24; h++) {
    const t = start + h * 3600000;
    if (sunAtSite(18.44, 77.45, t).elevation_deg > 45) return t;
  }
  return start + 12 * 3600000;
}

// A store with players, a 40 kW PUBLIC reactor design and a rover design, closed, so each
// test can change its schema before booting it at rate scale 12.
async function setup(t, players) {
  const start = middayAt(EPOCH);
  const providers = new Map([['jezero', flat], ['korolev', flat]]);
  const h = await harness(t, { start });
  const dir = h.dir;
  const pub = h.store.ensurePublic();
  const reactor = makeDesign({ name: 'Reactor 40kW', kind: 'structure', parts: [{ type: 'reactor', power_w: 40000, pos: [0, 1, 0] }] });
  h.store.transaction(() => h.store.putDesign(pub.id, reactor, true));
  const buggy = h.design('starter-buggy.json');
  const owners = players.map((name) => h.player(name));
  h.close();

  const clock = { now: start };
  const s = { start, dir, pub, reactor, buggy, owners, clock, env: null, onMeter: null };
  s.sql = (fn) => {
    const db = new DatabaseSync(path.join(dir, 'adf.db'));
    try { return fn(db); } finally { db.close(); }
  };
  s.open = async (publicModel) => {
    const store = openStore(dir, 7);
    const runtime = makeMarketRuntime(store.econ);
    const meter = (...args) => {
      s.onMeter?.(...args);
      return runtime.meter(...args);
    };
    const world = await makeWorld(store, providers, {
      mode: 'open', auto: false, now: () => clock.now, devPlacement: true, areas: new Map(), rateScale: 12,
      ...(publicModel !== undefined && { publicModel }),
      meter, owed: runtime.bankFloor, timers: runtime.timers, socket: runtime.socket, lessor: runtime.lessor,
      delivery: runtime.delivery, energyDelivery: runtime.energyDelivery, ownerChanged: runtime.ownerChanged,
    });
    runtime.attach(world);
    s.env = { store, world, books: makeBooks(store.econ, world), close() { world.close(); store.close(); s.env = null; } };
  };
  t.after(() => s.env?.close());
  s.stepTo = (to) => {
    clock.now = to;
    while (s.env.world.runTurn()) {}
  };
  s.publicDraw = () => s.env.world.powerLegs('jezero', clock.now, pub.id)
    .reduce((sum, leg) => sum + leg.power.generation_Wh * 3600000 / (leg.t1 - leg.t0), 0);
  s.assertClean = () => {
    const check = s.env.books.check();
    assert.deepEqual(check.violations, []);
    assert.equal(check.sites.jezero.verdict, 'clean');
    assert.equal(check.sites.korolev.verdict, 'clean');
  };
  s.storedModels = () => s.sql((db) => db.prepare('SELECT DISTINCT public_model FROM world_sites').all().map((r) => r.public_model));
  // Everything the PUBLIC reactor has generated through now, metered and not yet metered.
  s.generated = () => [...s.env.store.econ.meterRows(), ...s.env.world.energyNow('jezero', clock.now)]
    .reduce((sum, row) => sum + (row.thing_id === 'pub-reactor' && row.kind === 'generated' ? row.mJ : 0), 0);
  s.place = (rovers) => {
    owners.forEach((owner, i) => s.env.world.land.grant(owner, 'jezero', { pos: [-600 + 150 * i, -600], side_m: 100 }));
    s.env.world.add([
      make('pub-reactor', pub, reactor, { kind: 'placement', pos: [500, 0], time: clock.now }),
      ...rovers.map(([owner, battery_Wh], i) => make('rover-' + i, owner, buggy, { pos: [480 + 8 * i, 30], time: clock.now, battery_Wh })),
    ], clock.now);
    rovers.forEach(([owner], i) => s.env.world.command(owner, 'rover-' + i, { kind: 'charge', source: 'pub-reactor', to_fraction: 0.5 }));
  };
  return s;
}

// A site stored before the PUBLIC rules (public_model null) planned its public charge
// legs against an uncapped, rate-scaled reactor. Booting under the new rules at the same
// rate scale must close those legs under the old rules, or the reactor's metered
// generation (now capped) falls short of the direct draw already planned.
test('a legacy PUBLIC site with an open public charge leg boots under the new rules with clean books', async (t) => {
  // Each owner may draw PUBLIC.per_owner_cap_W: enough owners together draw more than the new cap.
  const s = await setup(t, ['Ann', 'Bob', 'Cid', 'Dee', 'Eve', 'Fay']);
  // Mark the site as stored before the PUBLIC rules.
  s.sql((db) => db.prepare('UPDATE world_sites SET public_model = NULL').run());

  await s.open(null);
  s.place(s.owners.map((owner) => [owner, 0]));
  s.stepTo(s.start + 60000);
  const drawn = s.publicDraw();
  assert.ok(drawn > 6000, `legacy public legs draw ${drawn} W, more than the new cap`);
  s.assertClean();

  s.env.close();
  s.clock.now += 5000;
  await s.open(PUBLIC_MODEL);
  s.assertClean();
  s.stepTo(s.clock.now + 15 * 60000);
  s.assertClean();
  const after = s.publicDraw();
  assert.ok(after <= 6000 + 1e-6, `public legs after the switch draw ${after} W`);
  s.env.close();
  assert.deepEqual(s.storedModels(), [PUBLIC_MODEL]);
});

// A store that ran Mars v2 before public_model existed has site_voxels; one from before
// Mars v2 does not. Only the second is legacy.
test('an unmarked store that already ran Mars v2 keeps the capped PUBLIC rules; one from before Mars v2 is legacy', async (t) => {
  const s = await setup(t, ['Ann']);
  const unmark = (dropVoxels) => s.sql((db) => {
    db.exec('ALTER TABLE world_sites DROP COLUMN public_model');
    if (dropVoxels) db.exec('DROP INDEX site_voxels_col; DROP TABLE site_voxels');
  });

  // Ran v2, unmarked, with a public charge in flight across the restart.
  await s.open();
  s.place([[s.owners[0], 0]]);
  s.stepTo(s.start + 30000);
  assert.ok(s.publicDraw() > 0);
  const from = s.generated(), fromTime = s.clock.now;
  s.stepTo(fromTime + 60000);
  s.env.close();
  unmark(false);
  await s.open();
  assert.deepEqual(s.storedModels(), [PUBLIC_MODEL]);
  s.stepTo(s.clock.now);
  assert.equal(s.generated() - from, 6000 * 60000, 'the PUBLIC reactor stays capped at 6 kW, unscaled, through the restart');
  s.stepTo(s.clock.now + 60000);
  assert.equal(s.generated() - from, 6000 * 120000);
  s.assertClean();
  s.env.close();

  // The same store with no site_voxels reads as stored before Mars v2.
  unmark(true);
  openStore(s.dir, 7).close();
  assert.deepEqual(s.storedModels(), [null]);
});

// A legacy PUBLIC charge whose meter write was refused is held (booksHold). The boot that
// switches the PUBLIC rules must leave that leg to settle under the old rules, or its
// recovery recomputes a different batch and is refused for good.
test('a held legacy PUBLIC charge recovers after the boot that switches the PUBLIC rules', async (t) => {
  t.mock.method(console, 'error', () => {});
  const s = await setup(t, ['Ann']);
  s.sql((db) => db.prepare('UPDATE world_sites SET public_model = NULL').run());
  let poison = true, attempts = 0;
  s.onMeter = (_rows, charges) => {
    if (!charges?.some(({ thing_id }) => thing_id === 'rover-0')) return;
    attempts++;
    if (poison) throw new Error('refused charge record');
  };
  const status = (id) => { const { thing } = s.env.world.get(id); return thing.status + '/' + (thing.reason ?? ''); };
  const held = () => auditEconomy({ econ: s.env.store.econ, world: s.env.world }).filter(({ check }) => check === 'books_error');

  await s.open(null);
  s.place([[s.owners[0], 0]]);
  for (let i = 0; i < 60 && s.env.world.get('rover-0').thing.current?.kind !== 'charge'; i++) s.stepTo(s.clock.now + 1000);
  const leg = s.env.world.get('rover-0').thing.current;
  assert.equal(leg.kind, 'charge');
  for (let i = 0; i < 3; i++) assert.throws(() => s.stepTo(leg.t1), { code: 'WORLD_METER_WRITE' });
  s.stepTo(leg.t1 + 2000);
  assert.equal(status('rover-0'), 'stopped/books_error');
  assert.equal(status('pub-reactor'), 'stopped/books_error');
  const battery = s.env.world.get('rover-0').state.battery_Wh;
  s.env.close();

  // The switch, with the meter still refusing: the hold stays, marked with the old rules.
  s.clock.now += 5000;
  const tries = attempts;
  await s.open(PUBLIC_MODEL);
  s.stepTo(s.clock.now);
  assert.equal(attempts, tries + 1);
  assert.equal(status('rover-0'), 'stopped/books_error');
  assert.equal(held().length, 2);
  assert.deepEqual(s.storedModels(), [PUBLIC_MODEL]);
  const row = s.sql((db) => JSON.parse(db.prepare("SELECT json FROM things WHERE id = 'rover-0'").get().json));
  assert.equal(row.booksHold.publicModel, null);
  s.env.close();

  // The meter takes it again: the leg settles as it was planned and the books are clean.
  poison = false;
  s.clock.now += 5000;
  await s.open(PUBLIC_MODEL);
  s.stepTo(s.clock.now);
  assert.equal(attempts, tries + 2);
  assert.deepEqual(held(), []);
  assert.notEqual(status('rover-0'), 'stopped/books_error');
  assert.ok(s.env.world.get('rover-0').state.battery_Wh > battery);
  s.assertClean();
  s.stepTo(s.clock.now + 15 * 60000);
  s.assertClean();
  assert.ok(s.publicDraw() <= 6000 + 1e-6);
});
