// Every design says whether one copy can ever ship, and why not (PLAYTEST.md B1).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { makeGame } from '../game.js';
import { seedSeason0 } from '../season0.js';
import { openStore } from '../storage.js';
import { root } from './fixture.js';

// One store with the stock designs for the whole file: each test makes its own player.
let shared;
const leave = [];
before(async () => { shared = await seeded({ after: (hook) => leave.push(hook) }); });
after(async () => { for (const hook of leave) await hook(); });
const fixture = () => shared;

async function seeded(t) {
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(parent, 'adf-play-cargo-ship-'));
  const store = openStore(dir, 7);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  seedSeason0(store, path.join(root, 'content/season0'));
  return { store, game: makeGame(store, { emit() {} }, () => 'http://test') };
}
const stockFile = (file) => JSON.parse(readFileSync(path.join(root, 'content/season0', file), 'utf8'));

test('design_get says whether a stock design can ever ship, and why not (B1)', async (t) => {
  const { store, game } = await fixture(t);
  const get = (file) => game.get(store.seededDesign(file).id, null);
  const reactor = await get('reactor-unit.json');
  assert.equal(reactor.can_ship, false);
  assert.equal(reactor.cannot_ship.code, 'plot_full');
  assert.match(reactor.cannot_ship.reason, /keep-out radius of 200 m does not fit a 120 m landing plot, which takes keep-outs up to 59 m/);
  const array = await get('solar-array.json');
  assert.deepEqual([array.can_ship, array.cannot_ship.code], [false, 'footprint']);
  assert.match(array.cannot_ship.reason, /fits neither the bay \(8 m across, 17\.24 m high\) nor a pallet/);
  for (const file of ['fold-array.json', 'battery-bank.json', 'starter-digger.json', 'starter-flyer.json', 'solar-tower.json']) {
    const design = await get(file);
    assert.equal(design.can_ship, true, file);
    assert.equal(design.cannot_ship, undefined, file);
  }
});

test('design_save says whether the saved design can ship: a 40 kWe reactor cannot, a 3 kWe one can (B1)', async (t) => {
  const { store, game } = await fixture(t);
  const player = store.createPlayer('Reactor Maker');
  const at = (name, power_w) => {
    const design = stockFile('reactor-unit.json');
    design.name = name;
    design.parts.find(({ type }) => type === 'reactor').power_w = power_w;
    return design;
  };
  const big = game.save(player, at('Big reactor', 40000));
  assert.equal(big.can_ship, false);
  assert.equal(big.cannot_ship.code, 'plot_full');
  const small = game.save(player, at('Small reactor', 3000));
  assert.equal(small.can_ship, true);
  // A refused load says the same as the flag.
  await assert.rejects(() => game.setCargo(player, big.id, { add: 1 }), (error) => error.message === 'plot_full' && error.detail.can_ship === false &&
    error.reason === big.cannot_ship.reason);
});

test('design_list rows carry what an agent picks a design by, and can_ship, in a few numbers (B5)', async (t) => {
  const { store, game } = await fixture(t);
  const { designs } = await game.list({ limit: '100' }, null);
  const row = (file) => designs.find(({ id }) => id === store.seededDesign(file).id);
  const caps = ({ battery_Wh, solar_W, reactor_W, hopper_m3, drive_W, dig_m3_h, can_ship }) => ({ battery_Wh, solar_W, reactor_W, hopper_m3, drive_W, dig_m3_h, can_ship });
  assert.deepEqual(caps(row('battery-bank.json')), { battery_Wh: 1638000, solar_W: 0, reactor_W: 0, hopper_m3: 0, drive_W: 0, dig_m3_h: 0, can_ship: true });
  assert.deepEqual(caps(row('starter-digger.json')), { battery_Wh: 55037, solar_W: 0, reactor_W: 0, hopper_m3: 1.06, drive_W: 12000, dig_m3_h: 200, can_ship: true });
  assert.deepEqual(caps(row('reactor-unit.json')), { battery_Wh: 0, solar_W: 0, reactor_W: 40000, hopper_m3: 0, drive_W: 0, dig_m3_h: 0, can_ship: false });
  assert.equal(row('reactor-unit.json').cannot_ship.code, 'plot_full');
  assert.equal(row('solar-array.json').solar_W, 33600);
  // The fields from before are all still there, and a row stays small.
  for (const key of ['id', 'name', 'kind', 'owner', 'mass_kg', 'cost_J', 'size', 'published', 'updated_at']) assert.ok(key in row('fold-array.json'), key);
  const sizes = designs.filter(({ can_ship }) => can_ship).map((design) => JSON.stringify(design).length);
  assert.ok(Math.max(...sizes) < 500, String(Math.max(...sizes)));
});

test('a cold design_list reads nothing per row beyond the row: capabilities and can_ship come from the stored summary (round 2, 11)', async (t) => {
  const { store } = await seeded(t);   // its own, since it counts what is read from it
  const calls = { designSummary: 0, designStatsJson: 0, design: 0, designStats: 0 };
  for (const key of ['designSummary', 'designStatsJson']) {
    const original = store[key].bind(store);
    store[key] = (...args) => { calls[key]++; return original(...args); };
  }
  for (const key of ['design', 'designStats']) {
    const original = store.stage[key].bind(store.stage);
    store.stage[key] = (...args) => { calls[key]++; return original(...args); };
  }
  // A fresh game: every cache is cold.
  const game = makeGame(store, { emit() {} }, () => 'http://test');
  const { designs } = await game.list({ limit: '100' }, null);
  assert.ok(designs.length > 35);
  assert.equal(calls.designSummary, 0);
  assert.equal(calls.designStatsJson, 0);
  // The Starship's own description, once, for the plot every check lays out.
  assert.ok(calls.design <= 1 && calls.designStats <= 1, JSON.stringify(calls));
  // And the list agrees with design_get, which reads the design itself.
  const fresh = makeGame(store, { emit() {} }, () => 'http://test');
  for (const row of designs) {
    const got = await fresh.get(row.id, null);
    assert.deepEqual([row.can_ship, row.cannot_ship?.code], [got.can_ship, got.cannot_ship?.code], row.name);
  }
});

// A 105 m solar disc as in the second replay: it stows in a small stack and spreads wide on Mars.
function solarDisc(name = 'Sun disc') {
  const parts = [];
  for (let i = 0; i < 18; i++) for (let k = 0; k < 18; k++) {
    const x = (i - 8.5) * 5.9, z = (k - 8.5) * 5.9;
    if (Math.hypot(x, z) > 52.5) continue;
    parts.push({ type: 'solar_panel', size: [5.4, 5.4], tech: 'silicon', pos: [x, 1, z], stowed: { pos: [0, 0.02 + parts.length * 0.04, 0], rot: [0, 0, 0] } });
  }
  return { format: 'adf/0', name, kind: 'structure', parts };
}

test('design_validate of a draft says can_ship, cannot_ship and keep_out_m as a save would, and stores nothing (round 4, 1 and 2)', async (t) => {
  const { store, game } = await fixture(t);
  const player = store.createPlayer('Disc Maker');
  const draft = solarDisc();
  const before = store.designBytes();
  const checked = game.validate(draft);
  assert.equal(store.designBytes(), before, 'nothing stored');
  assert.equal(checked.ok, true);
  assert.equal(checked.can_ship, false);
  assert.equal(checked.cannot_ship.code, 'plot_full');
  assert.ok(checked.keep_out_m > 59, String(checked.keep_out_m));
  // The reason says how the keep-out is worked out: the deployed footprint, not the stowed size.
  assert.match(checked.cannot_ship.reason, /keep-out radius of [\d.]+ m does not fit a 120 m landing plot/);
  assert.match(checked.cannot_ship.reason, /the distance from the design's origin to the farthest corner of its deployed footprint \(as on Mars, not stowed\)$/);
  const saved = game.save(player, draft);
  assert.deepEqual({ can_ship: saved.can_ship, cannot_ship: saved.cannot_ship }, { can_ship: checked.can_ship, cannot_ship: checked.cannot_ship });
  // By id (design_validate with an id answers with design_get's stats): the same fields.
  const { stats } = await game.get(saved.id, player);
  assert.deepEqual([stats.can_ship, stats.cannot_ship, stats.keep_out_m], [false, checked.cannot_ship, checked.keep_out_m]);
  // A reactor's keep-out is told as the reactor's.
  const reactor = await game.get(store.seededDesign('reactor-unit.json').id, null);
  assert.match(reactor.cannot_ship.reason, /its keep-out is its reactor's, 100 m at 10 kWe/);
  assert.equal(reactor.keep_out_m, 200);
  // One that ships: can_ship true and its keep-out; an invalid draft is its stats as before.
  const bank = JSON.parse((await import('node:fs')).readFileSync(path.join(root, 'content/season0/battery-bank.json'), 'utf8'));
  const fine = game.validate(bank);
  assert.deepEqual([fine.can_ship, fine.cannot_ship, fine.keep_out_m], [true, undefined, 3.72]);
  const broken = game.validate({ format: 'adf/0', name: 'Broken', kind: 'structure', parts: [{ type: 'box', size: [0, 1, 1], material: 'aluminum' }] });
  assert.equal(broken.ok, false);
  assert.equal(broken.can_ship, undefined);
});
