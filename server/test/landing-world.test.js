// The window closes as a timed job, with every plot and piece in one SQLite transaction.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DESIGN_STATS_VERSION } from '../../shared/design.js';
import { describeDesign, planLanding } from '../landing.js';
import { digest, EPOCH, forever, harness, make, sameDigest } from './world-fixture.js';

test('a landing skips a piece with invalid stats and still lands the plot and other cargo', async (t) => {
  const h = await harness(t, { withMeter: true });
  const owner = h.player('Alice'), buggy = h.shipped('starter-buggy.json'), bank = h.design('battery-bank.json');
  h.connection.prepare('UPDATE design_stats SET stats_json = ? WHERE design_id = ? AND version = ?')
    .run('{"ok":false}', buggy.id, DESIGN_STATS_VERSION);
  const result = h.world.landShips({ time: h.time, landings: [{ ship_id: 'test', site: 'jezero', owner,
    rect: [-60, -60, 60, 60], things: [{ id: 'skipped-vehicle', design_id: buggy.id, pos: [20, 0] },
      { id: 'good-cargo', design_id: bank.id, pos: [-20, 0] }] }] });
  assert.deepEqual(result, { landed: ['test'], skipped: [] });
  assert.equal(h.world.land.mine(owner).parcels[0].id, 'plot-test');
  assert.equal(h.world.get('good-cargo').thing.owner.id, owner.id);
  assert.throws(() => h.world.get('skipped-vehicle'), /not_found/);
});

test('landShips makes each plot and its things, deployed at 30% charge, once', async (t) => {
  const h = await harness(t);
  const ship = h.design('starship.json'), bank = h.design('battery-bank.json'), solar = h.design('solar-array.json');
  const buggy = h.shipped('starter-buggy.json');
  const designs = new Map([ship, bank, solar, buggy].map((d) => [d.id, describeDesign(JSON.parse(d.json), d.stats)]));
  const alice = h.player('Alice'), bob = h.player('Bob');
  const plan = planLanding({
    time: h.time,
    ships: [{ id: 'a1', site: 'jezero', number: 1, signup: 1, owner: alice }, { id: 'a2', site: 'jezero', number: 2, signup: 1, owner: alice },
      { id: 'b1', site: 'jezero', number: 1, signup: 2, owner: bob }],
    cargo: [{ ship_id: 'a1', design_id: bank.id, slot: -1, qty: 2 }, { ship_id: 'a1', design_id: buggy.id, slot: -1, qty: 1 },
      { ship_id: 'a2', design_id: solar.id, slot: -1, qty: 1 }, { ship_id: 'b1', design_id: buggy.id, slot: -1, qty: 2 }],
    designs, spots: { jezero: [[0, 0], [300, 0], [0, 300]] }, starship: { design_id: ship.id, ...designs.get(ship.id) },
  });
  const result = h.world.landShips(plan);
  assert.deepEqual(result, { landed: ['a1', 'b1', 'a2'], skipped: [] });
  const plots = h.world.land.mine(alice).parcels;
  assert.deepEqual(plots.map(({ id, kind, rect, open }) => [id, kind, rect, open]).sort(),
    [['plot-a1', 'plot', [-60, -60, 60, 60], false], ['plot-a2', 'plot', [-60, 240, 60, 360], false]]);
  const spec = new Map([ship, bank, solar, buggy].map((d) => [d.id, d.stats.perf.battery_Wh]));
  for (const { things, owner } of plan.landings) for (const { id, design_id, pos } of things) {
    const { thing } = h.world.get(id);
    assert.equal(thing.owner.id, owner.id);
    assert.equal(thing.deployed, true);
    assert.equal(thing.kind, design_id === buggy.id ? 'machine' : 'placement');
    assert.deepEqual(thing.state.pos, pos);
    assert.equal(thing.state.battery_Wh, spec.get(design_id) * 0.3);
  }
  // Again, and after a restart: nothing changes.
  const snapshot = JSON.stringify(plan.landings.flatMap(({ things }) => things.map(({ id }) => h.world.get(id).thing)));
  assert.deepEqual(h.world.landShips(plan), { landed: [], skipped: ['a1', 'b1', 'a2'] });
  h.close();
  await h.open();
  assert.deepEqual(h.world.landShips(plan), { landed: [], skipped: ['a1', 'b1', 'a2'] });
  assert.equal(JSON.stringify(plan.landings.flatMap(({ things }) => things.map(({ id }) => h.world.get(id).thing))), snapshot);
  // A plot the land rules refuse lands nothing.
  const clash = { time: h.time, landings: [{ ...plan.landings[2], ship_id: 'b2', rect: [10, 10, 130, 130], things: [] }] };
  assert.deepEqual(h.world.landShips(clash), {
    landed: [], skipped: [], refused: [{ ship_id: 'b2', reason: 'landing_taken' }],
  });
  assert.equal(h.world.land.mine(bob).parcels.length, 1);
});

function landing(h, time) {
  const owner = h.player('Lander'), rover = h.design('starter-buggy.json');
  return { time, landings: [0, 1].map((i) => ({
    ship_id: 'ship-' + i, site: 'jezero', owner, rect: [600 + i * 200, 0, 720 + i * 200, 120],
    things: [{ id: 'cargo-' + i, design_id: rover.id, pos: [660 + i * 200, 60], heading: 0 }],
  })) };
}

test('one landing commits the valid ships and reports each refused ship', async (t) => {
  const time = EPOCH + 1000, h = await harness(t, { landingAt: time });
  const plan = landing(h, time), [first, last] = plan.landings;
  plan.landings.splice(1, 0,
    { ...last, ship_id: 'clash', rect: first.rect },
    { ...last, ship_id: 'duplicate', things: first.things });
  h.time = time;
  assert.deepEqual(h.world.landShips(plan), {
    landed: ['ship-0', 'ship-1'], skipped: [],
    refused: [{ ship_id: 'clash', reason: 'landing_taken' }, { ship_id: 'duplicate', reason: 'landing_thing_exists' }],
  });
  assert.deepEqual(h.world.land.mine(first.owner).parcels.map(({ id }) => id).sort(), ['plot-ship-0', 'plot-ship-1']);
  for (const id of ['cargo-0', 'cargo-1']) h.world.program(first.owner, id, [{ kind: 'wait', seconds: 1 }]);
  await h.at(time + 2000);
  for (const id of ['cargo-0', 'cargo-1']) assert.equal(h.status(id), 'stopped/done');
  // The job may have failed to record the result after the world committed.
  assert.throws(() => h.world.landShips(plan), /landing_late/);
  const retry = time + 60000;
  h.world.moveLanding(retry);
  h.time = retry;
  assert.deepEqual(h.world.landShips({ ...plan, time: retry }), {
    landed: [], skipped: ['ship-0', 'ship-1'],
    refused: [{ ship_id: 'clash', reason: 'landing_taken' }, { ship_id: 'duplicate', reason: 'landing_taken' }],
  });
});

test('landing follows earlier and same-time jobs, even after restart', async (t) => {
  async function run(stepped, restart) {
    const time = EPOCH + 2000;
    const h = await harness(t, { landingAt: time });
    const plan = landing(h, time), rover = h.shipped('starter-buggy.json');
    h.add(make('before', h.founder, rover, { time: time - 1000, program: [{ kind: 'wait', seconds: 1 }] }),
      make('tie', h.founder, rover, { time, program: [{ kind: 'wait', seconds: 1 }] }));
    if (stepped) await h.at(time - 1000);
    if (restart) {
      h.close();
      await h.open();
    }
    h.time = time + 1000;
    assert.deepEqual(h.world.landShips(plan), { landed: ['ship-0', 'ship-1'], skipped: [] });
    await h.at(h.time);
    const events = h.world.changes('jezero', 0).events;
    const before = events.find((e) => e.things[0]?.id === 'before' && e.things[0].plan.length);
    const plot = events.find((e) => e.land?.[0]?.id === 'plot-ship-0');
    const after = events.find((e) => e.things[0]?.id === 'tie' && e.things[0].plan.length);
    assert.equal(plot.time, time);
    assert.ok(before.seq < after.seq && after.seq < plot.seq);
    h.close();
    return digest(h.dir);
  }
  const baseline = await run(false, false);
  for (const [stepped, restart] of [[true, false], [true, true]]) {
    sameDigest(baseline, await run(stepped, restart), 'ordered landing', ['events', 'things', 'parcels']);
  }
});

test('a landing rolled back in the writer leaves no plots, pieces or skipped ships', async (t) => {
  const h = await harness(t);
  const plan = landing(h, h.time);
  const seq = h.store.stage.peekSeq(), write = h.store.stage.writeThing;
  h.store.stage.writeThing = (...args) => {
    write(...args);
    if (args[0].id === 'cargo-1') throw new Error('landing write failed');
  };
  assert.throws(() => h.world.landShips(plan), /landing write failed/);
  assert.equal(h.store.stage.peekSeq(), seq);
  assert.equal(h.world.land.mine(plan.landings[0].owner).parcels.length, 0);
  for (const id of ['cargo-0', 'cargo-1']) assert.throws(() => h.world.get(id), /not_found/);
  h.store.stage.writeThing = write;
  assert.deepEqual(h.world.landShips(plan), { landed: ['ship-0', 'ship-1'], skipped: [] });
});

test('landing records roll back with plots and cargo and survive a kill after commit', { timeout: 60000 }, async (t) => {
  const time = EPOCH + 1000, h = await harness(t, { landingAt: time });
  const plan = landing(h, time), owner = plan.landings[0].owner;
  plan.landings = plan.landings.map((ship, spot) => ({ ...ship, spot, ship_id: h.store.ship(owner.id, spot + 1).id }));
  h.time = time;
  assert.throws(() => h.world.landShips({ ...plan, record: ({ landed }) => {
    assert.deepEqual(landed, plan.landings.map(({ ship_id }) => ship_id));
    h.store.recordShips(time, plan.landings);
    throw new Error('landing record failed');
  } }), /landing record failed/);
  assert.deepEqual(h.store.landings(), []);
  assert.deepEqual(h.world.land.mine(owner).parcels, []);
  for (const { id } of plan.landings.flatMap(({ things }) => things)) assert.throws(() => h.world.get(id), /not_found/);
  assert.throws(() => h.world.chargePlanning(owner.id, 'jezero', time), { message: 'overloaded', status: 503 });

  const planPath = join(h.dir, 'recorded-plan.json');
  await writeFile(planPath, JSON.stringify(plan));
  h.close();
  const child = spawn(process.execPath, [fileURLToPath(new URL('./world-child.mjs', import.meta.url)),
    h.dir, String(time), String(time), '--land-and-kill', planPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  try { assert.match(String((await Promise.race([once(child.stdout, 'data'), exit]))[0]), /landing committed/); }
  finally { child.kill('SIGKILL'); assert.deepEqual(await exit, [null, 'SIGKILL']); }
  await h.open();
  const records = h.store.landings();
  assert.equal(records.length, plan.landings.length);
  for (const ship of plan.landings) {
    const booked = records.find(({ ship_id }) => ship_id === ship.ship_id);
    assert.equal(booked.time, time);
    assert.deepEqual(booked.rect, ship.rect);
    assert.deepEqual(booked.things, ship.things);
    assert.ok(h.world.land.mine(owner).parcels.some(({ id, rect }) => id === booked.plot_id && rect.join() === booked.rect.join()));
    for (const { id, pos } of booked.things) assert.deepEqual(h.world.get(id).state.pos, pos);
  }
});

test('SIGKILL in a landing leaves a retry identical to a single commit', { timeout: 60000 }, async (t) => {
  async function run(kill) {
    const h = await harness(t);
    const plan = landing(h, h.time + 2000);
    h.time = plan.time;
    if (kill) {
      // The child pauses after writing the first piece, before committing the landing.
      const planPath = join(h.dir, 'plan.json');
      await writeFile(planPath, JSON.stringify(plan));
      h.close();
      const child = spawn(process.execPath, [fileURLToPath(new URL('./world-child.mjs', import.meta.url)),
        h.dir, String(h.time), String(h.time), '--mid-landing', planPath], { stdio: ['ignore', 'pipe', 'inherit'] });
      const exit = once(child, 'exit');
      try {
        const status = await Promise.race([once(child.stdout, 'data'), exit]);
        assert.match(String(status[0]), /in landing transaction/);
      } finally {
        child.kill('SIGKILL');
        await exit;
      }
      await h.open();
      assert.equal(h.world.land.mine(plan.landings[0].owner).parcels.length, 0);
      assert.throws(() => h.world.get('cargo-0'), /not_found/);
    }
    assert.deepEqual(h.world.landShips(plan), { landed: ['ship-0', 'ship-1'], skipped: [] });
    h.close();
    return digest(h.dir);
  }
  sameDigest(await run(false), await run(true), 'landing after SIGKILL', ['events', 'things', 'parcels']);
});

test('a fresh world starting after the reserved close still lands at the close', async (t) => {
  const time = EPOCH + 1000;
  const h = await harness(t, { start: time + 2000, landingAt: time });
  const plan = landing(h, time);
  assert.deepEqual(h.world.landShips(plan), { landed: ['ship-0', 'ship-1'], skipped: [] });
  assert.ok(h.world.changes('jezero', 0).events.every((event) => event.time === time));
  h.time += 1000;
  assert.deepEqual(h.world.landShips(plan), { landed: [], skipped: ['ship-0', 'ship-1'] });
});

test('a historical first landing cannot overtake newer committed work', async (t) => {
  const h = await harness(t);
  const plan = landing(h, h.time);
  await h.at(h.time + 1000);
  h.add(make('newer', h.founder, h.shipped('starter-buggy.json')));
  assert.throws(() => h.world.landShips(plan), /landing_late/);
  assert.deepEqual(h.world.land.mine(plan.landings[0].owner).parcels, []);
});

test('the landing job can replace a reservation behind the last world write', async (t) => {
  const old = await harness(t), plan = landing(old, EPOCH);
  await old.at(EPOCH + 1000);
  old.add(make('exhibit', old.founder, old.design('starter-buggy.json'), {
    time: old.time, program: [{ kind: 'wait', seconds: 1 }],
  }));
  old.close();
  const h = await harness(t, { dir: old.dir, start: old.time, landingAt: plan.time });
  assert.throws(() => h.world.landShips(plan), /landing_late/);
  const time = EPOCH + 6000;
  assert.deepEqual(h.world.moveLanding(time), { landingAt: time });
  await h.at(time - 1);
  assert.equal(h.status('exhibit'), 'stopped/done');
  h.time = time;
  assert.deepEqual(h.world.landShips({ ...plan, time }), { landed: ['ship-0', 'ship-1'], skipped: [] });
  assert.equal(h.world.changes('jezero', 0).events.find((e) => e.land?.[0]?.id === 'plot-ship-0').time, time);
});

test('a permanently failing landing releases its hold and both owners keep running', async (t) => {
  const time = EPOCH + 1000, h = await harness(t, { landingAt: time });
  const plan = landing(h, time), player = h.player('Player'), rover = h.shipped('starter-buggy.json');
  h.plot(player, [200, 0]);
  const program = forever([{ kind: 'wait', seconds: 5 }]);
  h.add(make('exhibit', h.founder, rover, { program }), make('player', player, rover, { pos: [200, 0], program }));

  const write = h.store.stage.writeThing;
  let failures = 0;
  h.store.stage.writeThing = (...args) => {
    write(...args);
    if (args[0].id === 'cargo-1') {
      failures++;
      throw new Error('broken landing writer');
    }
  };
  h.time = time;
  for (let i = 0; i < 3; i++) assert.throws(() => h.world.landShips(plan), /broken landing writer/);
  assert.equal(failures, 3);
  assert.deepEqual(h.world.land.mine(plan.landings[0].owner).parcels, []);
  await h.at(time + 30000);
  assert.ok(h.store.stage.latestTime() <= time);
  const workers = ['exhibit', 'player'];
  const ranAfter = async (since) => {
    const seq = h.store.stage.peekSeq() - 1;
    const ends = workers.map((id) => h.world.get(id).thing.plan.at(-1)?.t1 ?? since);
    await h.at(Math.max(since + 90000, ...ends.map((end) => end + 1)));
    const events = h.world.changes('jezero', seq).events;
    for (const id of workers) {
      assert.ok(events.some((event) => event.time > since && event.things.some((thing) => thing.id === id)), id);
    }
  };
  await ranAfter(time);
  assert.throws(() => h.world.landShips(plan), /landing_late/);
  const again = h.time + 60000;
  h.world.moveLanding(again);
  await h.at(again);
  assert.throws(() => h.world.landShips({ ...plan, time: again }), /broken landing writer/);
  await ranAfter(again);
});
