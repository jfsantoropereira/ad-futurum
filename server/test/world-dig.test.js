// Digging that finishes: ramps, piles, stop reasons, crews, and loading a hauler.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { validateProgram } from '../../shared/sim/program.js';
import { machineModel, slopeLimit } from '../../shared/sim/model.js';
import { loadElevation } from '../elevation.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { closedCut, digest, EPOCH, forever, harness, make, sameDigest, soilBalance, temp } from './world-fixture.js';

const quarry = (from, to, depth_m, pile, more = {}) => forever([
  { kind: 'dig', from, to, depth_m, on_full: 'next', ...more.dig }, { kind: 'dump', pos: pile, ...more.dump }]);
const stopped = (h, ...ids) => () => ids.every((id) => h.world.get(id).thing.status === 'stopped');
const heights = (h, pos, count, spacing) => h.world.scan('jezero', pos, count, spacing).cells.map(([y]) => y);

test('a trapped digger makes a ramp from its own side of the wall, including across restart', async (t) => {
  const h = await harness(t, { provider: closedCut });
  const owner = h.player('Ann'), cutter = h.design('excavator.json');
  h.plot(owner, [0, 0]);
  h.add(make('digger', owner, cutter));
  const target = [14, 0];
  h.world.command(owner, 'digger', { kind: 'go_to', pos: target });
  await h.until(stopped(h, 'digger'), 60000, 1000);
  assert.equal(h.status('digger'), 'stopped/no_path');
  h.world.program(owner, 'digger', [{ kind: 'dig', escape: target }]);
  await h.until(() => h.world.get('digger').thing.current?.kind === 'grade', 60000, 100);
  const position = h.world.get('digger').state.pos;
  h.close();
  await h.open();
  assert.deepEqual(h.world.get('digger').state.pos, position);
  await h.until(stopped(h, 'digger'), 1200000, 1000);
  assert.equal(h.status('digger'), 'stopped/done');
  assert.deepEqual(h.world.get('digger').state.pos, target);
  assert.ok(Math.abs(soilBalance(h).sum) < 1e-8);
});

test('SIGKILL in the middle of an escape cut replays its ground, soil and meter exactly once', { timeout: 60000 }, async (t) => {
  const target = [14, 0];
  async function run(kill) {
    const h = await harness(t, { provider: closedCut, withMeter: true });
    const owner = h.player('Ann'), cutter = h.design('excavator.json');
    h.plot(owner, [0, 0]);
    h.add(make('digger', owner, cutter));
    h.world.command(owner, 'digger', { kind: 'dig', escape: target });
    await h.until(() => h.world.get('digger').thing.current?.kind === 'grade', 60000, 100);
    const leg = h.world.get('digger').thing.current;
    assert.equal(leg?.kind, 'grade');
    if (kill) {
      h.close();
      const before = digest(h.dir);
      const pid = spawn(process.execPath, [new URL('./world-child.mjs', import.meta.url).pathname,
        h.dir, String(h.time), String(leg.t1 + 41), '--mid-escape'], { stdio: ['ignore', 'pipe', 'inherit'] });
      const exited = once(pid, 'exit');
      try {
        const [line] = await once(pid.stdout, 'data', { signal: AbortSignal.timeout(12000) });
        assert.match(String(line), /in escape transaction/);
      } finally {
        pid.kill('SIGKILL');
        assert.equal((await exited)[1], 'SIGKILL');
      }
      sameDigest(before, digest(h.dir), 'the unfinished cut');
      await h.open(leg.t1);
    }
    await h.at(EPOCH + 1200000);
    assert.equal(h.status('digger'), 'stopped/done');
    assert.deepEqual(h.world.get('digger').state.pos, target);
    assert.ok(Math.abs(soilBalance(h).sum) < 1e-8);
    return digest(h.dir);
  }
  sameDigest(await run(false), await run(true), 'escape after a kill');
});

const quarryBackup = process.env.ADF_QUARRY_BACKUP;
test('both Jezero Badgers escape on copies of the 21:00 backup', { skip: !quarryBackup, timeout: 60000 }, async (t) => {
  const providers = await loadElevation();
  for (const [number, trapped, goal, target] of [
    [1, [-728.755, -1479.25], [-755, -1441.5], [-710, -1479.25]],
    [2, [-768.25, -1463.755], [-769, -1441.5], [-764, -1451]],
  ]) {
    const dir = await temp(t, 'adf-quarry-backup-'), file = path.join(dir, 'adf.db');
    copyFileSync(quarryBackup, file);
    const peek = new DatabaseSync(file, { readOnly: true });
    let clock = peek.prepare('SELECT observed FROM world_runtime').get().observed + 1000;
    peek.close();
    const store = openStore(dir, 7);
    const world = await makeWorld(store, providers, { mode: 'founder', auto: false, now: () => clock, meter: store.econ.meter });
    try {
      const id = 'season0-jezero-machine-excavator-' + number, owner = store.ensureFounder();
      const run = (seconds) => {
        for (let i = 0; i < seconds; i++, clock += 1000) {
          while (world.runTurn()) {}
          if (world.get(id).thing.status === 'stopped') return i;
        }
        assert.fail(id + ' did not finish');
      };
      assert.deepEqual(world.get(id).state.pos, trapped);
      world.command(owner, id, { kind: 'go_to', pos: goal });
      run(120);
      assert.equal(world.get(id).thing.reason, 'no_path');
      world.command(owner, id, { kind: 'dig', escape: target });
      const seconds = run(600);
      assert.equal(world.get(id).thing.reason, 'done');
      assert.deepEqual(world.get(id).state.pos, target);
      t.diagnostic(id + ' reached ' + target.join(', ') + ' in ' + seconds + ' simulated seconds');
    } finally {
      world.close();
      store.close();
    }
  }
});

test('a lone digger finishes a pit: full depth, a ramp it can climb, itself outside, and a reason', { timeout: 120000 }, async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), sprout = h.design('starter-digger.json');
  h.plot(ann, [10, 0]);
  h.add(make('dg', ann, sprout, { pos: [-2, -8], program: quarry([2, -3], [7, 3], 0.8, [12, 12]) }));
  let lastDug = 0, stalled = 0, load = 0, dug = 0;
  const took = await h.until(() => {
    const now = h.world.get('dg');
    if (now.state.load_m3 > load) dug += now.state.load_m3 - load;
    load = now.state.load_m3;
    // It must keep making progress: never a quarter of an hour without digging.
    stalled = dug > lastDug ? 0 : stalled + 1;
    lastDug = dug;
    assert.ok(stalled < 15 || now.thing.status === 'stopped', 'stalled at ' + JSON.stringify(now.state.pos) + ' ' + now.thing.status + '/' + now.thing.reason);
    return now.thing.status === 'stopped';
  }, 10 * 3600000, 60000);
  assert.equal(h.status('dg'), 'stopped/nothing_to_dig', 'after ' + took / 60000 + ' min');
  const end = h.world.get('dg');
  assert.ok(end.state.pos[0] < 2 || end.state.pos[0] > 7 || Math.abs(end.state.pos[1]) > 3, 'the machine is outside its pit');
  assert.equal(end.state.load_m3, 0, 'with an empty hopper');
  // The far end is at depth across the middle lanes.
  const floor = heights(h, [6.5, 0], 3, 0.25);
  assert.ok(floor.every((y) => y < -0.7 && y > -0.83), 'floor ' + floor.map((y) => y.toFixed(2)));
  // Along the centre line the ground never rises faster than the loaded machine climbs.
  const model = machineModel(sprout.stats, JSON.parse(sprout.json)), limit = slopeLimit(model, model.hopper_kg);
  const line = h.world.scan('jezero', [4.5, 0], 23, 0.25).cells.filter((_, i) => Math.floor(i / 23) === 11).map(([y]) => y);
  for (let i = 4; i < line.length; i++) assert.ok((line[i - 4] - line[i]) <= limit * 1.0 + 0.03, `ramp too steep at ${i}: ${line[i - 4]} to ${line[i]}`);
  // The walls stand at 45 degrees in crusted ground, so little more than the pit itself comes out.
  assert.ok(dug > 11 && dug < 24, 'dug ' + dug);
  // Every bucket went to the pile and stayed there.
  const { sum } = soilBalance(h);
  assert.ok(Math.abs(sum) < 1e-9);
});

test('a machine stopped in the middle of its pit drives out when told to', { timeout: 60000 }, async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), sprout = h.design('starter-digger.json'), mule = h.design('hauler.json');
  h.plot(ann, [10, 0]);
  h.add(make('dg', ann, sprout, { pos: [-2, 0], program: quarry([2, -3], [10, 3], 0.6, [12, 20]) }));
  // Stop it while it is down in the cut, several times as the pit deepens.
  for (let round = 0; round < 6; round++) {
    await h.until(() => { const g = h.world.get('dg'); return g.state.pos[0] > 4 && g.state.pos[0] < 9 && Math.abs(g.state.pos[1]) < 3; }, 3600000, 2000);
    const at = h.world.get('dg').state.pos;
    h.world.command(ann, 'dg', { kind: 'go_to', pos: [-6, 0] });
    await h.until(stopped(h, 'dg'), 600000, 2000);
    assert.equal(h.status('dg'), 'stopped/done', `round ${round}: out of the pit from ${at}`);
    h.world.program(ann, 'dg', quarry([2, -3], [10, 3], 0.6, [12, 20]));
    await h.at(h.time + 900000);
  }
  // A hauler that cannot climb the pit wall is not sent down it, and one in the pit takes the ramp.
  const floor = Math.min(...heights(h, [8, 0], 5, 0.5));
  assert.ok(floor < -0.15, 'pit is ' + floor);
  h.add(make('m', ann, mule, { pos: [-8, 0], program: [{ kind: 'go_to', pos: [8.5, 0] }, { kind: 'go_to', pos: [20, 0] }] }));
  await h.until(stopped(h, 'm'), 1200000, 2000);
  assert.equal(h.status('m'), 'stopped/done');
});

test('a dig or a dump that cannot go on stops with its reason, and a step’s fallback carries on instead', { timeout: 60000 }, async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), sprout = h.design('starter-digger.json'), bank = h.design('battery-bank.json');
  h.plot(ann, [0, 0]);
  h.add(
    // A pile two metres across takes a few loads and no more.
    make('small-pile', ann, sprout, { pos: [-40, -40], program: quarry([-36, -42], [-30, -38], 0.5, [-40, -30], { dump: { radius_m: 2 } }) }),
    // The same, with somewhere else to go when the first pile is full.
    make('two-piles', ann, sprout, { pos: [-40, 20], program: forever([
      { kind: 'dig', from: [-36, 18], to: [-30, 22], depth_m: 0.5, on_full: 'next' },
      { kind: 'dump', pos: [-40, 30], radius_m: 2, on: { dump_full: [{ kind: 'dump', pos: [-25, 35], radius_m: 8 }] } }]) }),
    // A building stands where the machine would enter the cut from the west; the east is free.
    make('shed', ann, bank, { kind: 'placement', pos: [26, 0] }),
    make('west', ann, sprout, { pos: [40, 20], program: [{ kind: 'dig', from: [31.5, -1], to: [35, 1], depth_m: 0.03 }] }),
    make('east', ann, sprout, { pos: [40, -20], program: [{ kind: 'wait', seconds: 600 }, { kind: 'dig', from: [31.5, -1], to: [35, 1], depth_m: 0.03, entry: 'east' }] }),
    make('nothing', ann, sprout, { pos: [0, 40], program: [{ kind: 'dig', from: [0, 44], to: [0.5, 45], depth_m: 0.005 }, { kind: 'dig', from: [0, 44], to: [0.5, 45], depth_m: 0.005 }] }),
  );
  await h.until(stopped(h, 'small-pile', 'west', 'east', 'nothing'), 4 * 3600000, 30000);
  assert.equal(h.status('small-pile'), 'stopped/dump_full');
  assert.ok(h.world.get('small-pile').state.load_m3 > 0, 'what did not fit is still in the hopper');
  assert.equal(h.status('west'), 'stopped/dig_blocked');
  assert.equal(h.status('east'), 'stopped/done');
  assert.equal(h.status('nothing'), 'stopped/nothing_to_dig');
  await h.at(h.time + 2 * 3600000);
  assert.notEqual(h.status('two-piles'), 'stopped/dump_full');
  assert.ok(Math.max(...heights(h, [-25, 35], 9, 1)) > 0.2, 'the second pile is in use');
});

test('one owner’s crew shares a quarry and a pile: two dig about twice as much as one, and four more again', { timeout: 120000 }, async (t) => {
  const run = async (n) => {
    const h = await harness(t);
    const ann = h.player('crew'), sprout = h.design('starter-digger.json');
    h.plot(ann, [0, 0]);
    h.add(Array.from({ length: n }, (_, i) => make('dg' + i, ann, sprout,
      { pos: [-20, -15 + 10 * i], program: quarry([-10, -10], [10, 10], 0.6, [-36, 0], { dump: { radius_m: 12 } }) })));
    const load = new Map(), seen = new Map();
    let dug = 0;
    for (let at = 5000; at <= 2400000; at += 5000) {
      await h.at(EPOCH + at);
      for (let i = 0; i < n; i++) {
        const g = h.world.get('dg' + i), before = load.get(i) ?? 0;
        if (g.state.load_m3 > before) dug += g.state.load_m3 - before;
        load.set(i, g.state.load_m3);
        const key = g.thing.status === 'running' ? g.state.activity : g.thing.status + '/' + g.thing.reason;
        seen.set(key, (seen.get(key) ?? 0) + 1);
      }
    }
    const share = (key) => (seen.get(key) ?? 0) / (n * 480);
    return { dug, waiting: share('waiting/reserved'), stopped: [...seen.keys()].filter((k) => k.startsWith('stopped')) };
  };
  const one = await run(1), two = await run(2), four = await run(4);
  t.diagnostic(`40 min, 1 / 2 / 4 diggers: ${one.dug.toFixed(1)} / ${two.dug.toFixed(1)} / ${four.dug.toFixed(1)} m³; waiting for ground ${(100 * four.waiting).toFixed(0)}%`);
  assert.ok(two.dug > 1.7 * one.dug, 'two diggers');
  assert.ok(four.dug > 3.2 * one.dug, 'four diggers');
  assert.ok(four.waiting < 0.15, 'four diggers rarely wait for each other');
  assert.deepEqual([...one.stopped, ...two.stopped, ...four.stopped], []);
});

test('a digger loads a hauler, the hauler carries the soil away, and neither waits for ever', { timeout: 60000 }, async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), bob = h.player('bob');
  const sprout = h.design('starter-digger.json'), mule = h.design('hauler.json'), plant = h.design('regolith-plant.json');
  h.plot(ann, [0, 0]);
  const digger = (to, fallback) => forever([
    { kind: 'dig', from: [10, -4], to: [18, 4], depth_m: 0.4, on_full: 'next' },
    { kind: 'go_to', pos: [4, 0] },
    { kind: 'transfer', to, seconds: 60, ...(fallback && { on: { no_receiver: fallback } }) }]);
  h.add(make('digger', ann, sprout, { pos: [6, 0], program: digger('hauler', [{ kind: 'dump', pos: [0, 30] }]) }),
    make('hauler', ann, mule, { pos: [0, -10], program: forever([
      { kind: 'go_to', pos: [0, 0] }, { kind: 'load', seconds: 300 }, { kind: 'go_to', pos: [-30, 0] }, { kind: 'dump', pos: [-40, 0], radius_m: 8 }]) }),
    make('theirs', bob, mule, { pos: [0, 100] }));
  const model = machineModel(mule.stats, JSON.parse(mule.json));
  let most = 0, transfers = 0, wasGiving = false;
  for (let at = 2000; at <= 3600000; at += 2000) {
    await h.at(EPOCH + at);
    most = Math.max(most, h.world.get('hauler').state.load_m3);
    const giving = h.world.get('digger').state.activity === 'transfer';
    if (giving && !wasGiving) {
      transfers++;
      // Both stand still, within reach of each other, while the soil moves.
      const a = h.world.get('digger'), b = h.world.get('hauler');
      assert.equal(b.state.activity, 'load');
      assert.ok(Math.hypot(a.state.pos[0] - b.state.pos[0], a.state.pos[1] - b.state.pos[1]) <= 1.37 + model.radius_m + 1.5 + 1e-9);
    }
    wasGiving = giving;
  }
  assert.ok(transfers >= 8, transfers + ' transfers in an hour');
  assert.ok(most > 0.3, 'the hauler was loaded: ' + most);
  assert.ok(Math.max(...heights(h, [-40, 0], 13, 1)) > 0.15, 'and tipped at its pile');
  assert.ok(!h.status('digger').startsWith('stopped') && !h.status('hauler').startsWith('stopped'), h.status('digger') + ' ' + h.status('hauler'));

  // No receiver, or somebody else's machine, and no fallback: it stops and says so.
  h.world.program(ann, 'hauler', [{ kind: 'go_to', pos: [-60, -40] }]);
  h.world.program(ann, 'digger', digger('hauler'));
  await h.until(stopped(h, 'digger'), 1200000, 5000);
  assert.equal(h.status('digger'), 'stopped/no_receiver');
  h.world.command(ann, 'digger', { kind: 'transfer', to: 'theirs', seconds: 5 });
  await h.at(h.time + 10000);
  assert.equal(h.status('digger'), 'stopped/no_receiver', 'soil never crosses to another owner');
  // A hauler nobody loads moves on when its time is up.
  h.world.program(ann, 'hauler', [{ kind: 'load', seconds: 30 }, { kind: 'go_to', pos: [-60, -30] }]);
  await h.until(stopped(h, 'hauler'), 300000, 5000);
  assert.equal(h.status('hauler'), 'stopped/done');
  // A fixed plant with a hopper takes soil without a program of its own.
  h.add(make('plant', ann, plant, { kind: 'placement', pos: [0, -45] }));
  const held = h.world.get('digger').state.load_m3;
  if (plant.stats.perf.hopper_m3 > 0) {
    h.world.program(ann, 'digger', [{ kind: 'go_to', pos: [0, -45 + machineModel(plant.stats, JSON.parse(plant.json)).structure_radius_m + 2] }, { kind: 'transfer', to: 'plant', seconds: 30 }]);
    await h.until(stopped(h, 'digger'), 600000, 5000);
    assert.equal(h.status('digger'), 'stopped/done');
    assert.ok(h.world.get('plant').state.load_m3 > 0.9 * Math.min(held, plant.stats.perf.hopper_m3));
  }
  const { sum } = soilBalance(h);
  assert.ok(Math.abs(sum) < 1e-9, 'soil balance ' + sum);
});

test('a cut never goes under a machine that is standing still, programmed or not', { timeout: 60000 }, async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), sprout = h.design('starter-digger.json'), mule = h.design('hauler.json'), pup = h.design('starter-buggy.json');
  h.plot(ann, [0, 0]);
  h.add(make('waiting', ann, mule, { pos: [6, 0], program: [{ kind: 'repeat', times: 6, steps: [{ kind: 'wait', seconds: 3600 }] }] }),
    make('flat', ann, pup, { pos: [12, -6], battery_Wh: 0 }),
    make('dg', ann, sprout, { pos: [-6, 0], program: quarry([0, -8], [16, 8], 0.4, [-30, 0], { dump: { radius_m: 10 } }) }));
  await h.until(stopped(h, 'dg'), 5 * 3600000, 60000);
  assert.ok(Math.min(...heights(h, [8, 5], 5, 0.5)) < -0.3, 'the quarry was dug');
  for (const [id, pos] of [['waiting', [6, 0]], ['flat', [12, -6]]]) {
    const under = heights(h, pos, 5, 0.5);
    assert.ok(under.every((y) => y > -0.03 && y < 0.03), id + ' stands on ' + under.map((y) => y.toFixed(2)));
  }
  h.world.program(ann, 'waiting', [{ kind: 'go_to', pos: [-10, 20] }]);
  await h.until(stopped(h, 'waiting'), 600000, 5000);
  assert.equal(h.status('waiting'), 'stopped/done', 'and it can still drive off its island');
});

test('the worked programs in WORLD.md run to completion', { timeout: 120000 }, async (t) => {
  const guide = readFileSync(new URL('../../docs/WORLD.md', import.meta.url), 'utf8');
  const program = (name) => {
    const match = new RegExp('<!-- program: ' + name + ' -->\\s*```json\\n([\\s\\S]*?)```').exec(guide);
    assert.ok(match, 'the guide has a program called ' + name);
    const steps = JSON.parse(match[1]);
    assert.equal(validateProgram(steps), null, name + ' is a valid program');
    return steps;
  };
  const h = await harness(t);
  const ann = h.player('ann'), sprout = h.design('starter-digger.json'), mule = h.design('hauler.json'), bank = h.design('battery-bank.json');
  h.plot(ann, [0, 0]);
  h.add(make('bank', ann, bank, { kind: 'placement', pos: [0, 44] }),
    make('quarry', ann, sprout, { pos: [14, 6], battery_Wh: sprout.stats.perf.battery_Wh * 0.32, program: program('quarry') }),
    make('digger', ann, sprout, { pos: [-34, -10], program: program('digger') }),
    make('hauler', ann, mule, { pos: [-44, -12], program: program('hauler') }));
  // The quarry is done when its program stops; the pair when the digger has nothing left and both hoppers are empty.
  let charged = false, loaded = 0;
  const done = () => {
    const q = h.world.get('quarry'), d = h.world.get('digger'), m = h.world.get('hauler');
    charged ||= q.state.activity === 'charge';
    loaded = Math.max(loaded, m.state.load_m3);
    return q.thing.status === 'stopped' && d.state.activity === 'wait' && d.state.load_m3 === 0 && m.state.load_m3 === 0;
  };
  const took = await h.until(done, 12 * 3600000, 20000);
  assert.ok(done(), `after ${took / 3600000} h: quarry ${h.status('quarry')}, digger ${h.world.get('digger').state.activity}, hauler load ${h.world.get('hauler').state.load_m3}`);
  assert.equal(h.status('quarry'), 'stopped/nothing_to_dig');
  assert.ok(charged, 'the quarry digger charged at its owner’s bank on the way');
  assert.ok(loaded > 0.5, 'the hauler carried more than one digger’s hopper: ' + loaded);
  assert.ok(Math.min(...heights(h, [25, 6.5], 3, 0.5)) < -0.25 && Math.min(...heights(h, [-23, -4], 3, 0.5)) < -0.33, 'both pits are dug');
  const pile = (pos, n) => heights(h, pos, n, 1).reduce((sum, y) => sum + Math.max(0, y), 0);
  assert.ok(pile([20, -40], 25) + pile([40, -40], 25) > 3, 'the stockpile holds what the hauler brought');
  assert.ok(!h.status('digger').startsWith('stopped') && !h.status('hauler').startsWith('stopped'));
  t.diagnostic(`quarry and haul finished in ${(took / 3600000).toFixed(1)} h; hauler carried up to ${loaded.toFixed(1)} m³ a trip`);
  const { sum } = soilBalance(h);
  assert.ok(Math.abs(sum) < 1e-9);
});
