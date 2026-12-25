// The ground a site was stored on, and what happens when the server is given other ground.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadElevation } from '../elevation.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { DRIVE_LEG_M, Reach, searchLocalRoute } from '../world-reach.js';
import { MATERIALS } from '../../shared/sim/soil.js';
import { lattice, terrainProvider } from '../../shared/sim/terrain.js';
import { createGround } from '../../shared/ground.js';
import { checkpointAt } from '../../shared/sim/state.js';
import { EPOCH, exhibit, flat, harness, make, readMeter } from './world-fixture.js';

test('the sites’ provider is the shared height model, read from this tree’s own files', { timeout: 120000 }, async () => {
  const providers = await loadElevation(null, undefined, 'founder');
  assert.deepEqual([...providers.keys()].sort(), ['jezero', 'korolev']);
  for (const [site, given] of providers) {
    const provider = terrainProvider(given);
    assert.equal(provider.name, 'terrain-model');
    assert.match(provider.version, /^tm\d+-[0-9a-f]{32}$/);
    assert.equal(typeof provider.obstacles, 'function');
    const ground = createGround(lattice(provider));
    // The engine's ground on the provider is the provider's own surface, nodes and between them.
    for (const [x, z] of [[0, 0], [12.25, -7.5], [301.13, 44.07], [-1500.2, 900.9]]) {
      assert.equal(ground.virginHeightAt(x, z), provider.heightAt(x, z), site + ' ' + x + ',' + z);
      assert.ok(MATERIALS.includes(ground.baseMaterialAt(x, z)));
    }
    // The short answer about ice is the long one's.
    let ice = 0;
    for (let i = 0; i < 400; i++) {
      const x = ((i * 7919) % 9000) - 4500 + 0.11, z = ((i * 104729) % 9000) - 4500 - 0.07;
      assert.equal(provider.iceAt(x, z), provider.materialAt(x, z) === 'ice', site + ' ice at ' + x + ',' + z);
      if (provider.iceAt(x, z)) ice++;
    }
    assert.equal(ice > 0, site === 'korolev');
  }
  assert.notEqual(providers.get('jezero').version, providers.get('korolev').version);
  // Missing files stop the start-up; they are not replaced by a plain.
  await assert.rejects(loadElevation(null, '/nonexistent/grids', 'founder'), /terrain data for/);
});

test('other ground: the site stays shut until told to re-base, then starts again without edits or plans', { timeout: 60000 }, async (t) => {
  const h = await harness(t, { areas: exhibit() });
  const owner = h.founder, digger = h.design('starter-digger.json');
  h.add(make('mole', owner, digger, { pos: [0, 0], program: [{ kind: 'dig', from: [8, 0], to: [8, 0], depth_m: 0.2 }, { kind: 'go_to', pos: [40, 0] }] }),
    make('idle', owner, digger, { pos: [30, 30] }));
  await h.until(() => h.world.scan('jezero', [8, 0], 1).cells[0][0] < -0.01, 600000);
  assert.ok(h.world.scan('jezero', [8, 0], 1).cells[0][0] < -0.01, 'the ground is dug');
  const moleBefore = h.world.get('mole').thing;
  assert.ok(moleBefore.plan_seq != null, 'the machine is following a plan');
  const time = h.time;
  h.close();

  const other = new Map([['jezero', { ...flat, version: 'other-ground' }], ['korolev', flat]]);
  const logs = [], warn = console.warn, error = console.error;
  console.warn = (...a) => logs.push(['warn', a]);
  console.error = (...a) => logs.push(['error', a]);
  t.after(() => { console.warn = warn; console.error = error; });
  let store = openStore(h.dir, 7);
  try {
    // Without the setting: the site with works on it refuses, the other runs, nothing is lost.
    const shut = await makeWorld(store, other, { mode: 'open', auto: false, now: () => time, areas: new Map() });
    assert.throws(() => shut.snapshot('jezero'), { message: 'terrain_mismatch' });
    assert.equal(JSON.parse(shut.snapshot('korolev')).terrain.version, 'test-flat');
    shut.close();
    assert.match(String(logs.at(-1)[1][0]), /terrain mismatch.*ADF_TERRAIN_REBASE=reset/);
    assert.ok(store.stage.tiles('jezero').next().value || store.stage.bites('jezero').length, 'the stored edits are still there');

    // With it: the edits and the plans go, and it is said.
    const world = await makeWorld(store, other, { mode: 'open', auto: false, now: () => time, areas: new Map(), rebase: 'reset' });
    const said = logs.find(([kind, a]) => kind === 'warn' && /re-based/.test(a[0]));
    assert.ok(said, 'the re-base is logged');
    assert.deepEqual(said[1].slice(1, 6), ['jezero', 'custom', 'test-flat', 'custom', 'other-ground']);
    assert.ok(said[1][6] + said[1][7] > 0, 'tiles or bites were dropped');
    assert.equal(said[1][8], 1, 'one thing lost its plan');
    assert.equal(said[1][9], 2);
    assert.equal(JSON.parse(world.snapshot('jezero')).terrain.version, 'other-ground');
    assert.equal(world.scan('jezero', [8, 0], 1).cells[0][0], 0, 'the ground is the provider’s again');
    const mole = world.get('mole').thing;
    assert.equal(mole.plan_seq, null);
    assert.equal(mole.status, 'waiting', 'it keeps its program and will plan again');
    assert.equal(world.get('idle').state.pos.join(), '30,30');
    assert.equal([...store.stage.tiles('jezero')].length, 0);
    assert.equal(store.stage.bites('jezero').length, 0);
    // A follower that was up to date is told to start again from a snapshot.
    assert.equal(world.changes('jezero', moleBefore.plan_seq).reset, true);
    world.close();

    // The next start, with no setting, finds the site on its ground.
    logs.length = 0;
    const again = await makeWorld(store, other, { mode: 'open', auto: false, now: () => time + 1000, areas: new Map() });
    assert.equal(JSON.parse(again.snapshot('jezero')).terrain.version, 'other-ground');
    assert.equal(logs.filter(([, a]) => /terrain/.test(String(a[0]))).length, 0);
    again.close();
  } finally { store.close(); }
});

test('a boulder the terrain reports is driven round, not over', { timeout: 60000 }, async (t) => {
  const stone = { x: 20, y: 0.5, z: 0.3, radius: 2.5 };
  const stony = { ...flat, version: 'test-stones',
    obstacles: (x0, z0, x1, z1) => (stone.x + stone.radius > x0 && stone.x - stone.radius < x1 && stone.z + stone.radius > z0 && stone.z - stone.radius < z1 ? [stone] : []) };
  const run = async (provider) => {
    const h = await harness(t, { provider });
    h.add(make('walker', h.founder, h.design('starter-buggy.json'), { pos: [0, 0], program: [{ kind: 'go_to', pos: [40, 0] }] }));
    let nearest = Infinity;
    const took = await h.until(() => {
      const { state } = h.world.get('walker');
      nearest = Math.min(nearest, Math.hypot(state.pos[0] - stone.x, state.pos[1] - stone.z));
      return state.pos[0] === 40 && state.pos[1] === 0;
    }, 600000, 500);
    assert.deepEqual(h.world.get('walker').state.pos, [40, 0], 'it arrives');
    h.close();
    return { took, nearest };
  };
  const bare = await run(flat), round = await run(stony);
  assert.ok(bare.nearest < 1, 'on bare ground the straight line passes through the spot: ' + bare.nearest);
  assert.ok(round.nearest >= stone.radius, 'with the boulder there it keeps clear of it: ' + round.nearest);
  assert.ok(round.took > bare.took, 'and the way round is longer');
});

test('one drive crosses a kilometre of field without entering a closed plot or an ice barrier', async (t) => {
  const provider = { ...flat, version: 'long field', materialAt: (x, z) =>
    x >= 480 && x <= 490 && z < 320 ? 'ice' : 'regolith' };
  const h = await harness(t, { provider });
  const owner = h.player('Traveller'), other = h.player('Neighbour'), rover = h.design('starter-buggy.json');
  h.plot(owner, [0, 0]);
  const closed = h.plot(other, [840, 0]);
  const stops = new Set(), pos = [1190, 0];
  h.add(make('traveller', owner, rover));
  h.world.command(owner, 'traveller', { kind: 'go_to', pos });
  await h.at(h.time + 20000);
  const before = h.world.get('traveller').state.pos;
  h.close();
  await h.open();
  assert.deepEqual(h.world.get('traveller').state.pos, before);
  await h.until(() => {
    const { thing, state } = h.world.get('traveller');
    const [x, z] = state.pos, [x0, z0, x1, z1] = closed.rect;
    assert.ok(x < x0 || x > x1 || z < z0 || z > z1, 'the closed plot stays clear');
    stops.add(state.pos.join());
    return thing.status === 'stopped';
  }, 7200000, 2000);
  assert.equal(h.status('traveller'), 'stopped/done');
  assert.deepEqual(h.world.get('traveller').state.pos, pos);
  assert.ok([...stops].some((p) => Number(p.split(',')[1]) >= 320), 'the path went round the ice');
});

test('a local route around a failed first leg tests the legs it will drive', () => {
  const from = [0, 0], to = [215, 0], checked = new Set();
  const route = searchLocalRoute(from, to, {
    blocked: () => false,
    *edge(a, b) {
      // The 120 m prefix can fail the wheel test even when the 215 m line passes.
      if (a === from && b[0] === DRIVE_LEG_M && b[1] === 0) return -1;
      checked.add(JSON.stringify([a, b]));
      return 1;
    },
  });
  let result;
  do { result = route.next(); } while (!result.done);
  const { path } = result.value;
  assert.deepEqual(path.at(-1), to);
  for (let i = 1; i < path.length; i++) {
    const [a, b] = [path[i - 1], path[i]];
    assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1]) <= DRIVE_LEG_M);
    assert.ok(checked.has(JSON.stringify([a, b])));
  }
});

test('excavator-6 can turn onto its retreat after the backup’s proposed cut', () => {
  const from = [-669.495, -1384.5], mouth = [-662.745, -1384.5];
  // Signed wheel sample counts on the post-cut ground from the Nov 29 22:00 UTC
  // Jezero backup replay, in metres relative to the end of the proposed bite.
  // Parcel and keep-out checks were clear on these edges.
  const samples = {
    '0,0': {
      '6.75,0': -3, '2,0': -3, '0,2': -2, '-2,0': -2, '0,-2': -1, '2,2': -1, '-2,2': -1, '-2,-2': -2, '2,-2': -3,
      '1,0': 3, '0,1': -2, '-1,0': -2, '0,-1': -1, '1,1': -1, '-1,1': -1, '-1,-1': -2, '1,-1': -3, '6,0': -3, '5,1': 12,
    },
    '1,0': { '2,0': -1, '1,1': -2, '1,-1': -1, '2,1': 4, '0,1': -3, '0,-1': 4, '2,-1': -3 },
    '2,1': { '3,1': 3, '2,2': 3, '1,1': 3, '2,0': 3, '3,2': 4, '1,2': 4, '3,0': 4 },
    '3,1': { '4,1': 3, '4,2': 4, '4,0': 4 },
    '4,1': { '5,1': 3, '5,2': 4, '5,0': 4 },
    '5,1': { '6,1': 3, '6,2': 4, '6,0': 4, '6.75,0': 6 },
    '6,0': { '6.75,0': 3 },
  };
  const key = (point) => point.map((metres, axis) => Number((metres - from[axis]).toFixed(3))).join(',');
  function run(overrides) {
    const route = searchLocalRoute(from, mouth, {
      maxExpansions: 64, maxSamples: 2000, blocked: () => false, ...overrides,
      *edge(a, b) {
        const count = samples[key(a)]?.[key(b)];
        assert.notEqual(count, undefined, `uncaptured edge ${a} -> ${b}`);
        return count;
      },
    });
    let result;
    do { result = route.next(); } while (!result.done);
    return result.value;
  }
  assert.deepEqual(run(), { path: null, expansions: 1, samples: 18 });
  assert.deepEqual(run({ minGrid_m: 1 }), {
    path: [from, [-664.495, -1383.5], mouth], expansions: 8, samples: 138,
  });
  assert.deepEqual(run({ minGrid_m: 1, maxExpansions: 1 }), { path: null, expansions: 1, samples: 18 });
});

// Real ground costs much to work out, and a world that is opened again asks for all of it again.
function remembered(provider) {
  const keep = (read) => {
    const known = new Map();
    return (x, z) => {
      const key = x * 1e7 + z;
      let value = known.get(key);
      if (value === undefined) known.set(key, value = read(x, z));
      return value;
    };
  };
  return { ...provider, heightAt: keep(provider.heightAt), materialAt: keep(provider.materialAt) };
}

test('a Jezero delivery visitor can return to the landing lane on one drive', { timeout: 120000 }, async (t) => {
  const provider = remembered((await loadElevation(null, undefined, 'open')).get('jezero'));
  const h = await harness(t, { provider, withMeter: true });
  const supplier = h.player('Supplier'), buyer = h.player('Buyer');
  h.plot(supplier, [2500, -2400]);
  h.plot(supplier, [2500, -1950]);
  h.plot(buyer, [2900, -2550]);
  const badger = h.design('excavator.json'), bank = h.design('battery-bank.json');
  const ship = h.design('starship.json'), bin = h.design('fabricator.json'), array = h.design('fold-array.json');
  // The captured departure overlaps the plot edge by the machine's radius.
  const pos = [2907.1954200124783, -2610.10142586034], home = [2480, -2006];
  const rover = make('supplier', supplier, badger, { pos, heading: -51.15, battery_Wh: 257257.162421 });
  const place = (id, owner, design, pos) => make(id, owner, design, { kind: 'placement', pos });
  h.add(rover, place('plant', buyer, bin, [2912.5, -2605]),
    place('buyers-ship', buyer, ship, [2900, -2596]),
    place('supply-array', supplier, array, [2488, -2402]),
    place('lane-bank', supplier, bank, [2487, -2005]),
    place('lane-ship', supplier, ship, [2500, -1996]),
    ...Array.from({ length: 11 }, (_, i) => place('array-' + i, supplier, array, [2458 + i * 3, -1978])));

  h.world.command(supplier, rover.id, { kind: 'go_to', pos: [2500, -2400] });
  await h.at(h.time + 1000);
  assert.equal(h.status(rover.id), 'stopped/no_path');
  assert.deepEqual(h.world.get(rover.id).state.pos, pos);

  h.world.command(supplier, rover.id, { kind: 'go_to', pos: home });
  await h.until(() => {
    const { thing, state } = h.world.get(rover.id);
    return thing.status === 'stopped' || state.activity === 'drive';
  }, 1800000, 1000);
  const progress = h.world.get(rover.id);
  assert.equal(progress.state.activity, 'drive', progress.thing.reason);
  h.close();
  await h.open();
  assert.deepEqual(h.world.get(rover.id).state.pos, progress.state.pos);
  await h.until(() => h.status(rover.id).startsWith('stopped'), 7200000, 5000);
  assert.equal(h.status(rover.id), 'stopped/done');
  assert.deepEqual(h.world.get(rover.id).state.pos, home);
  h.world.command(supplier, rover.id, { kind: 'go_to', pos: [2905, -2605] });
  await h.at(h.time + 1000);
  assert.equal(h.status(rover.id), 'stopped/no_entry');
});

test('soil lands in a published drive and the machine replans the same action', async (t) => {
  const h = await harness(t, { withMeter: true });
  const owner = h.player('Road crew'), rover = h.design('starter-buggy.json'), mule = h.design('hauler.json');
  h.plot(owner, [0, 0]);
  const traveller = make('traveller', owner, rover, { pos: [-54, 0] });
  const dump = make('dump', owner, mule, { pos: [0, 6] });
  dump.state.soil = [0, 9];
  const target = [54, 0];
  h.add(traveller, dump);
  h.world.program(owner, traveller.id, [
    { kind: 'go_to', pos: target },
    { kind: 'wait', seconds: 30 },
    { kind: 'go_to', pos: [52, 22] },
  ]);
  await h.at(h.time + 1);
  const original = h.world.get(traveller.id).thing;
  assert.equal(original.current.kind, 'drive');
  h.world.command(owner, dump.id, { kind: 'dump', pos: [0, 0], radius_m: 6 });
  let cut;
  for (let step = 0; step < 60 && !cut; step++) {
    h.time += 1000;
    let pending;
    do {
      pending = h.world.runTurn();
      cut = [...h.store.stage.things('jezero')].find((row) => row.id === traveller.id)?.routeCut;
    } while (!cut && pending);
  }
  assert.ok(cut, 'the changed ground booked an interruption before the old plan ended');
  const checkpoint = checkpointAt(original, cut.time).pos;
  assert.ok(checkpoint[0] < 0, 'the interruption precedes the pile');
  h.close();
  await h.open(h.time + 120000);
  assert.deepEqual(h.world.get(traveller.id).state.pos, checkpoint);
  await h.until(() => h.status(traveller.id) === 'stopped/done', 900000, 2000);
  assert.ok(h.world.scan('jezero', [0, 0], 3, 0.5).cells.some(([y]) => y > 0.1));
  assert.deepEqual(h.world.get(traveller.id).state.pos, [52, 22]);
});

test('the engine stages a drive beyond the site search window', async (t) => {
  const h = await harness(t);
  const owner = h.player('Traveller'), other = h.player('Neighbour'), rover = h.design('starter-buggy.json');
  h.plot(owner, [0, 0]);
  h.plot(other, [4096, 0]);
  h.add(make('traveller', owner, rover));
  const pos = [7000, 0];
  h.world.command(owner, 'traveller', { kind: 'go_to', pos });
  await h.at(h.time + 5 * 3600000);
  assert.equal(h.status('traveller'), 'stopped/done');
  assert.deepEqual(h.world.get('traveller').state.pos, pos);
});

test('a distant target on ice is refused before searching the site', async (t) => {
  const provider = { ...flat, version: 'distant ice', materialAt: (x) => x > 300 ? 'ice' : 'regolith' };
  const h = await harness(t, { provider });
  const owner = h.player('Traveller'), rover = h.design('starter-buggy.json');
  h.plot(owner, [0, 0]);
  h.add(make('traveller', owner, rover));
  h.world.command(owner, 'traveller', { kind: 'go_to', pos: [1100, 0] });
  const window = Math.floor(h.time / 60000), before = h.store.stage.planning(owner.id, window).work;
  await h.at(h.time + 1);
  assert.equal(h.status('traveller'), 'stopped/no_path');
  assert.ok(h.store.stage.planning(owner.id, window).work - before < 10);
});

test('a long drive can go round an ice rim outside the first search window', async (t) => {
  const provider = { ...flat, version: 'wide ice rim', materialAt: (x, z) =>
    x >= 730 && x <= 770 && z < 1230 ? 'ice' : 'regolith' };
  const h = await harness(t, { provider });
  const owner = h.player('Traveller'), rover = h.design('starter-buggy.json');
  h.plot(owner, [0, 0]);
  h.add(make('traveller', owner, rover));
  const target = [1500, 0];
  h.world.command(owner, 'traveller', { kind: 'go_to', pos: target });
  await h.at(h.time + 6 * 3600000);
  assert.equal(h.status('traveller'), 'stopped/done');
  assert.deepEqual(h.world.get('traveller').state.pos, target);
});

test('a single transfer takes soil to an owned bin on a distant plot', async (t) => {
  const h = await harness(t);
  const owner = h.player('Hauler'), neighbor = h.player('Neighbour');
  const digger = h.shipped('starter-digger.json'), plant = h.design('regolith-plant.json');
  h.plot(owner, [0, 0]);
  h.plot(neighbor, [600, 0]);
  h.plot(owner, [1200, 0]);
  const giver = make('giver', owner, digger);
  giver.state.soil = [0, 0.25];
  h.add(giver, make('bin', owner, plant, { kind: 'placement', pos: [1200, 0] }));
  h.world.command(owner, 'giver', { kind: 'transfer', to: 'bin', seconds: 60 });
  await h.at(h.time + 2 * 3600000);
  assert.equal(h.status('giver'), 'stopped/done');
  assert.equal(h.world.get('giver').state.load_m3, 0);
  assert.equal(h.world.get('bin').state.load_m3, 0.25);
});

test('a kill before the drive interruption commits replays the same route and meter', { timeout: 60000 }, async (t) => {
  async function run(kill) {
    const h = await harness(t, { withMeter: true });
    const owner = h.player('Road crew'), rover = h.design('starter-buggy.json'), mule = h.design('hauler.json');
    const plot = h.plot(owner, [0, 0]);
    const traveller = make('traveller', owner, rover, { pos: [-54, 0] });
    const dump = make('dump', owner, mule, { pos: [0, 6] });
    dump.state.soil = [0, 9];
    h.add(traveller, dump);
    h.world.command(owner, traveller.id, { kind: 'go_to', pos: [54, 0] });
    await h.at(h.time + 1);
    h.world.command(owner, dump.id, { kind: 'dump', pos: [0, 0], radius_m: 6 });
    h.close();
    if (kill) {
      const file = fileURLToPath(new URL('./world-child.mjs', import.meta.url));
      const child = spawn(process.execPath, [file, h.dir, String(h.time), String(h.time + 60000), '--mid-reroute']);
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
      const exit = once(child, 'exit');
      const message = await Promise.race([
        once(child.stdout, 'data').then(([chunk]) => String(chunk)),
        exit.then(([code]) => 'child exited ' + code),
      ]);
      assert.match(message, /in route transaction/);
      child.kill('SIGKILL');
      assert.equal((await exit)[1], 'SIGKILL');
    }
    await h.open(h.time + 10000);
    await h.at(h.time + 600000);
    const { thing, state } = h.world.get(traveller.id);
    assert.equal(thing.reason, 'done');
    assert.deepEqual(state.pos, [54, 0]);
    const meter = readMeter(h.dir).map(({ owner_id, thing_id, ...row }) => ({
      ...row, thing_id: thing_id === plot.id ? 'road-plot' : thing_id,
    }));
    return { state, meter };
  }
  assert.deepEqual(await run(true), await run(false));
});

test('a short drive through a narrow gap joins the site route', async (t) => {
  const provider = { ...flat, version: 'narrow exit', materialAt: (x, z) =>
    x < 36 && (z < 0 || z > 4) ? 'ice' : 'regolith' };
  const h = await harness(t, { provider });
  const owner = h.player('Traveller'), pup = h.design('starter-buggy.json');
  h.plot(owner, [2500, 2500]);
  h.add(make('traveller', owner, pup, { pos: [0, 2] }));
  const target = [42, 1100];
  h.world.command(owner, 'traveller', { kind: 'go_to', pos: target });
  await h.at(h.time + 5 * 3600000);
  assert.equal(h.status('traveller'), 'stopped/done');
  assert.deepEqual(h.world.get('traveller').state.pos, target);
});

test('a drive can turn out of a pocket between the 2 m search points', async (t) => {
  const provider = { ...flat, version: 'pocket and ramp', heightAt(x, z) {
    const pocket = x >= -0.75 && x <= 1.75 && Math.abs(z) <= 0.75;
    const ramp = x >= 0.25 && x <= 1.75 && z >= 0;
    return pocket || ramp ? 0 : 1;
  } };
  const h = await harness(t, { provider });
  const owner = h.player('Driver'), rover = h.design('starter-buggy.json');
  h.plot(owner, [0, 0]);
  h.add(make('rover', owner, rover));
  const pos = [1, 14];
  h.world.command(owner, 'rover', { kind: 'go_to', pos });
  await h.at(h.time + 120000);
  assert.equal(h.status('rover'), 'stopped/done');
  assert.deepEqual(h.world.get('rover').state.pos, pos);
});

test('wheel samples use short and large roads and keep their edges on natural ground', async (t) => {
  const h = await harness(t);
  const owner = h.player('Road test'), rover = h.design('starter-buggy.json');
  h.store.replaceSite('jezero', h.founder.id, [], [
    { id: 'short', type: 'road', width_m: 8, points: [[-40, -32], [40, -32]] },
    { id: 'long', type: 'road', width_m: 8, points: [[-1200, 0], [1200, 0]] },
  ]);
  h.close();
  await h.open();
  h.plot(owner, [0, 150]);
  const lanes = [['short', -32], ['long', 0], ['edge', 4], ['bare', 20]];
  for (const [id, z] of lanes) {
    h.add(make(id, owner, rover, { pos: [-16, z] }));
    h.world.command(owner, id, { kind: 'go_to', pos: [16, z] });
  }
  await h.at(h.time + 1000);
  const drives = lanes.map(([id]) => {
    const { thing } = h.world.get(id);
    assert.equal(thing.current?.kind, 'drive');
    return { ms: thing.current.t1 - thing.current.t0, battery: thing.current.end.battery_Wh };
  });
  assert.deepEqual(drives[0], drives[1]);
  assert.deepEqual(drives[2], drives[3]);
  assert.ok(drives[0].ms < drives[2].ms);
  assert.ok(drives[0].battery > drives[2].battery);
});

test('a local wheel test is reused only over the same ground tiles', () => {
  const ground = createGround(() => 0);
  const reach = new Reach({ ground, provider: { iceAt: () => false } });
  let tested = 0;
  const edge = (branch) => reach.localEdge('Pup', [2, 0], [6, 0], 2, branch, function* () {
    tested++;
    return branch.heightAt(4, 0) > 0 ? -1 : 1;
  }).next().value;
  assert.equal(edge(ground.fork()), 1);
  ground.dump(100, 100, 1);
  assert.equal(edge(ground.fork()), 1);
  assert.equal(tested, 1);

  const forecast = ground.fork();
  forecast.dump(4, 0, 1);
  assert.equal(edge(forecast), -1);
  assert.equal(edge(ground), 1);
  assert.equal(tested, 2);

  const sliced = reach.localEdge('Mule', [2, 0], [6, 0], 2, ground, function* () {
    const clear = ground.heightAt(4, 0) === 0;
    yield;
    return clear ? 1 : -1;
  });
  assert.equal(sliced.next().done, false);
  const edit = ground.merge(ground.prepare({ kind: 'dump', x: 4, z: 0, soil: [0, 1] }));
  assert.equal(sliced.next().value, 1);
  ground.restore(edit.before);
  const resample = reach.localEdge('Mule', [2, 0], [6, 0], 2, ground, function* () {
    return 2;
  });
  assert.equal(resample.next().value, 2);
});
