// The plot as a third limit beside mass and volume: the manifest lays the hold out
// as the landing will (plotFit) and refuses a piece that cannot be placed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { testTerrain } from '../../shared/sim/terrain.js';
import { describeDesign, planLanding, plotFit } from '../landing.js';
import { fixture, root, sample } from './fixture.js';
import { designFile } from './world-fixture.js';
import { makeDesign } from '../input.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { makeGame } from '../game.js';
import { seedSeason0 } from '../season0.js';
import { openStore } from '../storage.js';

const files = ['starship', 'fold-array', 'battery-bank', 'solar-array', 'tank-oxygen', 'fabricator', 'excavator', 'hauler',
  'starter-buggy', 'starter-truck', 'lamp-post', 'beacon', 'power-hub', 'habitat', 'greenhouse'];
const designs = new Map(files.map((file) => [file, describeDesign(JSON.parse(readFileSync(path.join(root, 'content/season0', file + '.json'), 'utf8')))]));
const describe = (id) => designs.get(id) ?? { ok: false };
const starship = { design_id: 'starship', ...designs.get('starship') };
const post = (body, token) => ({ method: 'POST', body, token });

test('the manifest and the landing agree on what a hold leaves aboard, for any hold', () => {
  let seed = 7;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pool = files.slice(1);
  for (let round = 0; round < 60; round++) {
    const rows = [], kinds = 1 + Math.floor(random() * 6);
    for (let k = 0; k < kinds; k++) {
      const design_id = pool[Math.floor(random() * pool.length)];
      rows.push({ ship_id: 's', design_id, slot: random() < 0.3 ? Math.floor(random() * 6) : -1, qty: 1 + Math.floor(random() * (random() < 0.3 ? 120 : 12)) });
    }
    const fit = plotFit(rows, describe, starship);
    for (const terrain of [{}, { jezero: testTerrain() }]) {
      const plan = planLanding({ time: 0, ships: [{ id: 's', site: 'jezero', number: 1, signup: 1, owner: { id: 'p', name: 'P' } }],
        cargo: rows, designs, spots: { jezero: [[0, 0]] }, starship, terrain });
      assert.deepEqual(plan.kept.map(({ design_id, slot, n, reason }) => ({ design_id, slot, n, reason })),
        fit.unplaced.map((piece) => ({ ...piece, reason: 'no_room' })), JSON.stringify(rows));
      assert.equal(plan.landings[0].things.length - 1, fit.placed);
    }
  }
});

test('adding pieces one at a time: the plot is refused 409 plot_full like mass, and the manifest shows the room left', { timeout: 300000 }, async (t) => {
  // The add path itself, in-process (over HTTP the write rate limit spaces an agent's adds out anyway).
  const dir = await mkdtemp(path.join(process.env.DATA_DIR ?? tmpdir(), 'adf-plot-test-'));
  const store = openStore(dir, 7);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  seedSeason0(store, path.join(root, 'content/season0'));
  const game = makeGame(store, { emit() {} }, () => '');
  const id = (file) => store.seededDesign(file).id;
  const farmer = store.createPlayer('Array Farmer'), fold = id('fold-array.json');
  let manifest = await game.manifest(farmer);
  assert.deepEqual(manifest.plot, { side_m: 120, fits: true, placed: 0, unplaced: [], more: [] });
  const times = [];
  for (let i = 1; ; i++) {
    const started = performance.now();
    let refused = null;
    try { manifest = await game.setCargo(farmer, fold, { add: 1 }); } catch (error) { refused = error; }
    times.push(performance.now() - started);
    if (refused) {
      assert.equal(refused.status, 409);
      assert.equal(refused.message, 'plot_full');
      assert.deepEqual(refused.failures, [{ design_id: fold, qty: 1, reason: 'plot_full' }]);
      assert.equal(i - 1, manifest.plot.placed);
      break;
    }
    // The room the manifest shows is exact: one copy fewer each time, and the refusal comes when it is spent.
    assert.equal(manifest.plot.more[0].qty, i === 1 ? manifest.plot.more[0].qty : times.prev - 1);
    times.prev = manifest.plot.more[0].qty;
    assert.ok(i < 240);
  }
  assert.equal(manifest.plot.more[0].qty, 0);
  assert.deepEqual((await game.manifest(farmer)).plot, manifest.plot);
  t.diagnostic(`Fold arrays: ${manifest.plot.placed} added one at a time, mean ${(times.reduce((a, b) => a + b) / times.length).toFixed(1)} ms, worst ${Math.max(...times).toFixed(1)} ms an add`);

  // A full 240-piece hold, one piece at a time: Pups, lamp posts (chargers) and two small
  // structures of the player's own (no stock design packs 240 into the bay by itself).
  const loader = store.createPlayer('Piece Loader');
  const box = (name, size) => makeDesign({ format: 'adf/0', name, kind: 'structure', parts: [{ type: 'box', size, material: 'aluminum' }] });
  const crate = box('Crate', [0.5, 0.4, 0.5]), post = box('Post', [0.3, 1, 0.3]);
  const pup = makeDesign(JSON.parse(readFileSync(designFile('starter-buggy.json'), 'utf8')));
  store.transaction(() => { for (const design of [pup, crate, post]) store.putDesign(loader.id, design); });
  const small = [pup.id, crate.id, id('lamp-post.json'), post.id];
  const each = [];
  let last;
  for (let i = 0; i < 240; i++) {
    const started = process.threadCpuUsage();
    last = await game.setCargo(loader, small[i % small.length], { add: 1 });
    const { user, system } = process.threadCpuUsage(started);
    each.push((user + system) / 1000);
  }
  assert.equal(last.plot.placed, 240);
  const sorted = each.toSorted((a, b) => a - b);
  t.diagnostic(`240-piece hold: ${each.length} adds, ${last.plot.placed} placed, mean ${(each.reduce((a, b) => a + b) / each.length).toFixed(1)} ms, median ${sorted[sorted.length >> 1].toFixed(1)} ms, worst ${sorted.at(-1).toFixed(1)} ms`);
  assert.ok(sorted[sorted.length >> 1] < 100, 'an add takes under 100 ms of CPU (median)');
});

test('a hold that already exceeds its plot keeps its pieces, is marked, and takes nothing more', async (t) => {
  const f = await fixture(t);
  const { token, player } = await f.signup('Over Loaded');
  const seeded = (await f.json('/api/designs?published=1&limit=100')).designs.filter((d) => d.owner.name === 'FOUNDER');
  const fold = seeded.find((d) => d.name === 'Fold array').id, rover = seeded.find((d) => d.name === sample.name).id;
  // Loaded before the plot was a limit: written straight to the hold.
  const db = new DatabaseSync(path.join(f.dir, 'data', 'adf.db'));
  t.after(() => db.close());
  const ship = db.prepare('SELECT id FROM ships WHERE account_id = ? AND number = 1').get(player.id).id;
  db.prepare('INSERT INTO ship_cargo VALUES (?, ?, -1, 120)').run(ship, fold);
  const manifest = await f.json('/api/manifest', { token });
  assert.equal(manifest.items.find((item) => item.design_id === fold).qty, 120);
  const plan = plotFit([{ design_id: 'fold-array', slot: -1, qty: 120 }], describe, starship);
  assert.deepEqual(manifest.plot, { side_m: 120, fits: false, placed: plan.placed, unplaced: [{ design_id: fold, qty: 120 - plan.placed }], more: [] });
  // Nothing more goes aboard, of any design; taking pieces off is always allowed.
  assert.equal((await f.json('/api/manifest/items', post({ design_id: rover, add: 1 }, token), 409)).error, 'plot_full');
  assert.equal((await f.json('/api/manifest/items', post({ design_id: fold, add: 1 }, token), 409)).error, 'plot_full');
  const fewer = await f.json('/api/manifest/items', post({ design_id: fold, add: -10 }, token));
  assert.equal(fewer.items.find((item) => item.design_id === fold).qty, 110);
  assert.equal(fewer.plot.unplaced[0].qty, 110 - plan.placed);
});
