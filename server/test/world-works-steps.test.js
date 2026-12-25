// Founder works, continued (a file of its own, so that it runs beside world-works.test.js):
// the same answer however time is stepped, and the crew that comes from the site layout.
import assert from 'node:assert/strict';
import { mkdir, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { testTerrain } from '../../shared/sim/terrain.js';
import { LAND } from '../world-land.js';
import { seedSeason0 } from '../season0.js';
import { designFile, digest, EPOCH, exhibit, forever, harness, make, sameDigest, soilBalance, temp } from './world-fixture.js';

const founderWorld = (t, options = {}) => harness(t, { mode: 'founder', feeds: new Map(), areas: exhibit(), ...options });
const bumpy = () => testTerrain({ height: (x, z) => 0.03 * x + 0.01 * z + 0.25 * Math.sin(x / 5) * Math.cos(z / 7), version: 'bumpy' });
const gradeProgram = (strip) => forever([{ kind: 'grade', ...strip, tolerance_m: 0.05,
  on: { full: [{ kind: 'dump', pos: [45, 25], radius_m: 10 }], no_soil: [{ kind: 'dig', from: [-30, 12], to: [-14, 26], depth_m: 1, on_full: 'next' }] } }]);

const END = EPOCH + 1500000;
function works(h) {
  const founder = h.founder;
  const badger = h.design('excavator.json'), mule = h.design('hauler.json'), sprout = h.design('starter-digger.json'), plant = h.design('regolith-plant.json');
  const bank = h.design('battery-bank.json');
  const heap = { kind: 'stockpile', polygon: [[60, -20], [60, 20], [90, 20], [90, -20]], height_m: 5 };
  const crew = forever([{ kind: 'dig', from: [-12, -10], to: [8, 10], depth_m: 1.2, on_full: 'next' }, heap], 0.05);
  const paver = make('paver', founder, mule, { pos: [20, 64], battery_Wh: mule.stats.perf.battery_Wh * 0.2,
    program: forever([{ kind: 'sinter', from: [26, 60], to: [29, 60], width_m: 3, thickness_m: 0.03, on: { no_charge: [{ kind: 'charge', source: 'power', to_fraction: 0.5 }] } }]) });
  h.add(make('power', founder, bank, { kind: 'placement', pos: [14, 60] }), make('bin', founder, plant, { kind: 'placement', pos: [40, -50] }),
    make('c0', founder, badger, { pos: [-28, -8], program: crew }), make('c1', founder, badger, { pos: [-28, 0], program: crew }), make('c2', founder, sprout, { pos: [-28, 8], program: crew }),
    make('grader', founder, badger, { pos: [-8, 40], program: gradeProgram({ from: [0, 40], to: [30, 40], width_m: 5 }) }),
    make('digger', founder, badger, { pos: [14, -38], program: forever([{ kind: 'dig', from: [0, -44], to: [10, -34], depth_m: 0.6, on_full: 'next' }, { kind: 'go_to', pos: [20, -30] },
      { kind: 'transfer', to: 'hauler', seconds: 120, on: { no_receiver: [{ kind: 'dump', pos: [10, -60], radius_m: 6 }] } }], 0.05) }),
    make('feeder', founder, sprout, { pos: [30, -62], program: forever([{ kind: 'dig', from: [20, -66], to: [26, -60], depth_m: 0.3, on_full: 'next' }, { kind: 'go_to', pos: [31, -50] },
      { kind: 'transfer', to: 'bin', seconds: 60, on: { no_receiver: [{ kind: 'wait', seconds: 20 }] } }], 0.05) }),
    make('hauler', founder, mule, { pos: [26, -30], program: forever([{ kind: 'go_to', pos: [26, -30] }, { kind: 'load', seconds: 300 }, { kind: 'if', condition: { kind: 'hopper_empty' }, then: [{ kind: 'wait', seconds: 30 }], else: [heap] }], 0.05) }),
    paver);
}

test('founder machines dig, haul, grade and sinter on sloping ground to the same events, things and ground however time is stepped', { timeout: 300000 }, async (t) => {
  const run = async (stepper) => {
    const kinds = new Set();
    const h = await founderWorld(t, { provider: bumpy(), feeds: new Map([['jezero', new Map([['bin', 6000]])]]) });
    const event = h.store.stage.event.bind(h.store.stage);
    h.store.stage.event = (site, time, view, id) => {
      for (const row of view.things) for (const s of row.plan ?? []) for (const part of s.kind === 'cycle' ? s.segments : [s]) kinds.add(part.kind + (part.bite ? ':' + part.bite.kind : ''));
      return event(site, time, view, id);
    };
    works(h);
    await stepper(h);
    const balance = soilBalance(h);
    return { dir: h.dir, kinds, balance };
  };
  const reference = await run((h) => h.at(END));
  for (const kind of ['drive', 'dig:dig', 'dump:dump', 'grade:grade', 'sinter', 'sinter:pave', 'transfer', 'load', 'charge', 'waiting']) {
    assert.ok(reference.kinds.has(kind), 'the scenario exercises ' + kind + ': ' + [...reference.kinds]);
  }
  assert.ok(Math.abs(reference.balance.sum) < 1e-9 && reference.balance.settled > 0 && reference.balance.fed > 0,
    'ground + hoppers + slab settlement + bin feed = ' + reference.balance.sum + ': ' + JSON.stringify(reference.balance));
  const expected = digest(reference.dir);
  let seed = 4242;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const variants = {
    'random steps, with reads between': async (h) => {
      let time = EPOCH;
      while (time < END) {
        await h.at(time = Math.min(END, time + 1 + Math.floor(rnd() * 9000)));
        h.world.snapshot('jezero', false, '', [0, 0], 128);
        h.world.scan('jezero', [0, 0], 21, 2);
        h.world.tiles('jezero', [0, 0], 3);
        h.world.near('jezero', [0, 0], 64);
      }
    },
    'random steps with restarts': async (h) => {
      let time = EPOCH;
      while (time < END) {
        await h.at(time = Math.min(END, time + 1 + Math.floor(rnd() * 60000)));
        h.close();
        await h.open();
      }
    },
  };
  for (const [name, stepper] of Object.entries(variants)) {
    const other = await run(stepper);
    sameDigest(expected, digest(other.dir), name);
    assert.ok(Math.abs(other.balance.sum) < 1e-9, name + ': conservation');
  }
});

test('with legacy claims enabled, a claim’s lapse is a job in time order: the same whether time is stepped finely, in one jump, or across a restart', { timeout: 120000 }, async (t) => {
  const SOL = 88775244, MIN = 60000;
  const run = async ({ fine, restart }) => {
    const h = await harness(t, { land: { ...LAND, claims_per_ship: 2 } });
    const ann = h.player('ann'), sprout = h.design('starter-digger.json');
    h.plot(ann, [0, 0]);
    h.world.land.claim(ann, 'jezero', { from: [200, 0], to: [230, 30] });
    h.add(make('s', ann, sprout, { pos: [205, 15] }));
    await h.at(h.time + 50 * MIN);
    h.world.command(ann, 's', { kind: 'dig', from: [210, 10], to: [212, 12], depth_m: 0.05 });
    await h.at(h.time + 10 * MIN);
    const worked = h.world.land.mine(ann).parcels.find((p) => p.kind === 'claim').worked;
    assert.ok(worked > EPOCH + 50 * MIN, 'the cut counted from when it landed');
    if (restart) { h.close(); await h.open(); }
    // Come back twenty minutes before the claim would lapse and dig again.
    const back = worked + 7 * SOL - 20 * MIN, span = Math.round((back - h.time) / 1000), hours = Math.floor(span / 3600);
    h.world.program(ann, 's', [{ kind: 'repeat', times: hours, steps: [{ kind: 'wait', seconds: 3600 }] }, { kind: 'wait', seconds: Math.max(1, span - hours * 3600) },
      { kind: 'dig', from: [214, 10], to: [216, 12], depth_m: 0.05 }]);
    if (fine) { await h.at(back - 5 * MIN); for (let time = back - 5 * MIN; time < back + 40 * MIN; time += 1000) await h.at(time); } else await h.at(back + 40 * MIN);
    const claim = h.world.land.mine(ann).parcels.find((p) => p.kind === 'claim');
    const result = { held: Boolean(claim), worked: claim?.worked, digger: h.status('s') };
    // And left alone, it lapses exactly seven sols after that last cut, however we get there.
    if (fine) await h.at(result.worked + 7 * SOL - 1);
    else { h.close(); await h.open(result.worked + 7 * SOL - 1); await h.at(result.worked + 7 * SOL - 1); }
    result.beforeLapse = h.world.land.mine(ann).parcels.some((p) => p.kind === 'claim');
    await h.at(result.worked + 7 * SOL);
    result.afterLapse = h.world.land.mine(ann).parcels.some((p) => p.kind === 'claim');
    h.close();
    return { ...result, parcels: digest(h.dir).parcels };
  };
  const a = await run({ fine: true }), b = await run({ fine: false }), c = await run({ fine: true, restart: true });
  assert.deepEqual(a, { ...a, held: true, digger: 'stopped/done', beforeLapse: true, afterLapse: false });
  assert.deepEqual(b, a, 'one step over the lapse');
  assert.deepEqual(c, a, 'a restart, then fine steps');
});

test('FOUNDER’s machines come from the site layout with their programs, keep their progress, and the lead can change a program', { timeout: 120000 }, async (t) => {
  const dir = await temp(t, 'adf-layout-');
  const content = path.join(dir, 'content');
  await mkdir(content);
  for (const file of ['excavator.json', 'hauler.json']) await copyFile(designFile(file), path.join(content, file));
  const quarry = forever([{ kind: 'dig', from: [0, 0], to: [10, 10], depth_m: 0.5, on_full: 'next' }, { kind: 'dump', pos: [30, 5], radius_m: 8 }], 0.05);
  const layout = (machines) => writeFile(path.join(content, 'site-jezero.json'), JSON.stringify({ placements: [], machines }));
  await layout([{ key: 'badger-1', file: 'excavator.json', pos: [-12, 5], name: 'Badger 1', program: quarry },
    { key: 'mule-1', file: 'hauler.json', pos: [-20, 20], name: 'Mule 1' }]);
  await writeFile(path.join(content, 'site-korolev.json'), JSON.stringify({ placements: [] }));
  const data = path.join(dir, 'data');
  await mkdir(data);
  // Opened the way the server does: the layout seeds the world.
  const { openStore } = await import('../storage.js');
  const { makeWorld } = await import('../world.js');
  let time = EPOCH, store, world;
  const open = async () => {
    store = openStore(data, 7);
    world = await makeWorld(store, new Map([['jezero', testTerrain()], ['korolev', testTerrain()]]), { mode: 'founder', auto: false, now: () => time, seeds: seedSeason0(store, content), areas: exhibit(), feeds: new Map() });
  };
  const close = () => { world.close(); store.close(); };
  const step = async (to) => { time = to; while (world.runTurn()) await new Promise((resolve) => setImmediate(resolve)); };
  t.after(() => { try { close(); } catch { /* already closed */ } });
  await open();
  await step(EPOCH + 600000);
  const badger = world.get('season0-jezero-machine-badger-1'), mule = world.get('season0-jezero-machine-mule-1');
  assert.equal(badger.thing.owner.name, 'FOUNDER');
  assert.equal(badger.thing.status, 'running');
  assert.equal(mule.thing.status, 'idle', 'a machine listed without a program stands idle');
  const listed = world.admin.machines('jezero');
  assert.deepEqual(listed.machines.map((m) => m.thing.id), ['season0-jezero-machine-badger-1', 'season0-jezero-machine-mule-1']);
  assert.deepEqual(listed.machines[0].program, quarry, 'the lead reads the program a machine is running');
  // A restart with the same layout changes nothing: same place, same program, no fresh start.
  const events = store.stage.sequence('jezero'), pos = badger.state.pos;
  close();
  await open();
  assert.equal(store.stage.sequence('jezero'), events);
  assert.notDeepEqual(world.get('season0-jezero-machine-badger-1').state.pos, [-12, 5]);
  assert.deepEqual(world.get('season0-jezero-machine-badger-1').state.pos, pos);
  // The lead gives the Mule a program and changes the Badger's. Both survive a restart with the old layout.
  const shuttle = forever([{ kind: 'go_to', pos: [-20, 60] }, { kind: 'go_to', pos: [-20, 20] }]);
  const deeper = forever([{ kind: 'dig', from: [0, 0], to: [10, 10], depth_m: 1, on_full: 'next' }, { kind: 'dump', pos: [30, 5], radius_m: 8 }], 0.05);
  world.admin.program('season0-jezero-machine-mule-1', shuttle);
  world.admin.program('season0-jezero-machine-badger-1', deeper);
  await step(time + 60000);
  close();
  await open();
  await step(time + 60000);
  assert.deepEqual(world.admin.machines('jezero').machines.map((m) => m.program), [deeper, shuttle]);
  assert.equal(world.get('season0-jezero-machine-mule-1').thing.status, 'running');
  // When the layout's own program for a machine changes, the layout wins for that machine; a machine it drops goes.
  close();
  const wider = forever([{ kind: 'dig', from: [0, 0], to: [14, 10], depth_m: 0.5, on_full: 'next' }, { kind: 'dump', pos: [30, 5], radius_m: 8 }], 0.05);
  await layout([{ key: 'badger-1', file: 'excavator.json', pos: [-12, 5], name: 'Badger 1', program: wider }]);
  await open();
  await step(time + 120000);
  const left = world.admin.machines('jezero').machines;
  assert.deepEqual(left.map((m) => m.thing.id), ['season0-jezero-machine-badger-1'], 'the Mule the layout no longer lists is gone');
  assert.deepEqual(left[0].program, wider);
  // Nobody but FOUNDER is ever anything here.
  const player = store.createPlayer('visitor', 'hash-visitor');
  for (const attempt of [() => world.command(player, left[0].thing.id, { kind: 'go_to', pos: [0, 0] }), () => world.program(player, left[0].thing.id, shuttle),
    () => world.stop(player, left[0].thing.id), () => world.land.claim(player, 'jezero', { from: [0, 0], to: [10, 10] }), () => world.land.grant(player, 'jezero', { pos: [0, 0] }),
    () => world.place(player, 'jezero', { plot: { pos: [300, 300] } }), () => world.list(player), () => world.land.mine(player)]) {
    assert.throws(attempt, { message: 'founder_only', status: 403 });
  }
  close();
});
