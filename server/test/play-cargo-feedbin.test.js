// The stock Feed bin is a structure, so that it can be a delivery bin (PLAYTEST.md
// C5). Retyping changed its id: ships not yet landed that carry the old one carry
// the new one after the next start; landed ships keep their record.
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { describeDesign, plotRoom } from '../landing.js';
import { designContent, makeDesign } from '../input.js';
import { seedSeason0 } from '../season0.js';
import { openStore } from '../storage.js';
import { root } from './fixture.js';

test('the stock Feed bin is a structure with a hopper: it lands as a placement, so it can take deliveries (C5)', async () => {
  const design = JSON.parse(await readFile(path.join(root, 'content/season0/feed-bin.json'), 'utf8'));
  assert.equal(design.kind, 'structure');
  const described = describeDesign(design);
  assert.equal(described.kind, 'placement');
  assert.equal(described.hopper, true);
});

// A data directory seeded from the content as it was, with the Feed bin a machine,
// and a way to start again with the corrected content.
async function oldContent(t, windowDays = 7) {
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(parent, 'adf-play-cargo-feedbin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const content = path.join(dir, 'content/season0'), data = path.join(dir, 'data');
  await cp(path.join(root, 'content/season0'), content, { recursive: true });
  await mkdir(data);
  const current = JSON.parse(await readFile(path.join(content, 'feed-bin.json'), 'utf8'));
  const old = { ...current, kind: 'machine' };
  await writeFile(path.join(content, 'feed-bin.json'), JSON.stringify(old));
  // A bin on the Korolev map, which ships without any.
  const map = JSON.parse(await readFile(path.join(content, 'site-korolev.json'), 'utf8'));
  map.placements.push({ key: 'feed-bin-1', file: 'feed-bin.json', pos: [1600, -340], rot_y: 0 });
  await writeFile(path.join(content, 'site-korolev.json'), JSON.stringify(map));
  const oldId = designContent(old).id, newId = designContent(current).id;
  assert.notEqual(oldId, newId);
  let store = openStore(data, windowDays);
  const warnings = [];
  const seed = () => {
    const warn = console.warn;
    console.warn = (line) => warnings.push(line);
    try { seedSeason0(store, content); } finally { console.warn = warn; }
  };
  seed();
  t.after(() => store.close());
  return {
    oldId, newId, warnings, get store() { return store; }, seed,
    // Stop, put the corrected (or any) Feed bin in the content, and start again.
    async restart(design = current) {
      store.close();
      await writeFile(path.join(content, 'feed-bin.json'), JSON.stringify(design));
      store = openStore(data, windowDays);
      seed();
    },
    old, current,
  };
}

test('ships that carry the old Feed bin carry the corrected one after a start; landed ships and the old id are kept (C5)', async (t) => {
  const f = await oldContent(t);
  let { store } = f;
  const { oldId, newId } = f;
  assert.equal(store.seededDesign('feed-bin.json').id, oldId);
  const loader = store.createPlayer('Bin Loader'), lander = store.createPlayer('Bin Lander');
  const ship = (player, number) => f.store.ship(player.id, number).id;
  const fold = store.seededDesign('fold-array.json').id;
  store.transaction(() => {
    store.setCargo(ship(loader, 1), oldId, -1, 2);
    store.setCargo(ship(loader, 1), fold, -1, 1);
    store.setCargo(ship(loader, 2), oldId, 3, 1);
    store.setCargo(ship(lander, 1), oldId, -1, 1);
    // Landed with the old bin aboard: that hold is a record.
    store.recordShips(Date.now(), [{ ship_id: ship(lander, 1), owner: lander, site: 'jezero', spot: 0,
      rect: [0, 0, 120, 120], things: [{ id: `land-${ship(lander, 1)}-ship`, design_id: oldId, pos: [60, 60], heading: 0 }] }]);
  });
  const versions = () => [ship(loader, 1), ship(loader, 2), ship(lander, 1)].map((id) => f.store.manifest(id).version);
  const before = versions();

  await f.restart();
  store = f.store;
  assert.equal(store.seededDesign('feed-bin.json').id, newId);
  assert.deepEqual(store.manifest(ship(loader, 1)).cargo, [{ slot: -1, design_id: fold, qty: 1 }, { slot: -1, design_id: newId, qty: 2 }]
    .sort((a, b) => a.design_id.localeCompare(b.design_id)));
  assert.deepEqual(store.manifest(ship(loader, 2)).cargo, [{ slot: 3, design_id: newId, qty: 1 }]);
  assert.deepEqual(store.manifest(ship(lander, 1)).cargo, [{ slot: -1, design_id: oldId, qty: 1 }]);
  // The changed ships say so by their version; the landed one does not change.
  assert.deepEqual(versions(), [before[0] + 1, before[1] + 1, before[2]]);
  // The old id still reads, for the landed record, and nobody loads it anew.
  assert.ok(store.design(oldId, loader.id));
  assert.equal(store.loadable(oldId, loader.id), false);
  assert.equal(store.loadable(newId, loader.id), true);
  // The bin on the map is a placement of the corrected design (the world adopts it, as for any corrected seed).
  const bins = store.placements('korolev').filter(({ name }) => name === 'Feed bin');
  assert.ok(bins.length > 0);
  assert.ok(bins.every(({ design_id }) => design_id === newId));
  assert.deepEqual(f.warnings, []);

  // A start with the same content again changes nothing.
  f.seed();
  assert.deepEqual(versions(), [before[0] + 1, before[1] + 1, before[2]]);
});

test('a ship whose hold would no longer fit its plot with the corrected bin keeps the old one, said in one line (round 2, 2)', async (t) => {
  const f = await oldContent(t);
  const { oldId, newId } = f, store = f.store;
  const full = store.createPlayer('Full Hold'), light = store.createPlayer('Light Hold');
  const id = (file) => store.seededDesign(file).id;
  // A bin, a Pup (so the plot keeps a lane) and as many fold arrays as fit behind it:
  // the structure's 8 m keep-out moves the lane back and leaves arrays without room.
  const hold = (extra) => [{ design_id: oldId, slot: -1, qty: 1 }, { design_id: id('starter-buggy.json'), slot: -1, qty: 1 }, { design_id: id('fold-array.json'), slot: -1, qty: extra }];
  let folds = 0;
  while (plotRoom(store, hold(folds + 1))?.fits) folds++;
  assert.ok(folds > 10, String(folds));
  const fullShip = store.ship(full.id, 1).id, lightShip = store.ship(light.id, 1).id;
  store.transaction(() => {
    for (const { design_id, slot, qty } of hold(folds)) store.setCargo(fullShip, design_id, slot, qty);
    store.setCargo(lightShip, oldId, -1, 1);
  });
  await f.restart();
  assert.ok(f.store.manifest(fullShip).cargo.some(({ design_id }) => design_id === oldId), 'the full hold keeps the old bin');
  assert.equal(plotRoom(f.store, f.store.manifest(fullShip).cargo).fits, true);
  assert.deepEqual(f.store.manifest(lightShip).cargo, [{ slot: -1, design_id: newId, qty: 1 }]);
  assert.equal(f.warnings.length, 1);
  assert.match(f.warnings[0], new RegExp(`^season0: feed-bin.json: ship 1 of Full Hold \\(${fullShip}\\) keeps ${oldId}: with ${newId} its hold would not fit its landing plot$`));
});

test('nothing is moved after the window has closed (round 2, 3a)', async (t) => {
  const f = await oldContent(t, 0);
  const player = f.store.createPlayer('Late');
  const ship = f.store.ship(player.id, 1).id;
  f.store.transaction(() => f.store.setCargo(ship, f.oldId, -1, 1));
  await f.restart();
  assert.deepEqual(f.store.manifest(ship).cargo, [{ slot: -1, design_id: f.oldId, qty: 1 }]);
  assert.match(f.warnings.join('\n'), /the window has closed; ships carrying/);
});

test('a player who saved the same old JSON as their own design keeps it (round 2, 3b)', async (t) => {
  const f = await oldContent(t);
  const player = f.store.createPlayer('Own Copy');
  f.store.transaction(() => f.store.putDesign(player.id, makeDesign(f.old)));
  const ship = f.store.ship(player.id, 1).id;
  f.store.transaction(() => f.store.setCargo(ship, f.oldId, -1, 1));
  await f.restart();
  assert.deepEqual(f.store.manifest(ship).cargo, [{ slot: -1, design_id: f.oldId, qty: 1 }]);
});

test('rolling the content back moves nothing back, and moving a design onto itself changes nothing (round 2, 3c, 3d)', async (t) => {
  const f = await oldContent(t);
  const player = f.store.createPlayer('Steady');
  const ship = f.store.ship(player.id, 1).id;
  f.store.transaction(() => f.store.setCargo(ship, f.oldId, 2, 1));
  await f.restart();
  assert.deepEqual(f.store.manifest(ship).cargo, [{ slot: 2, design_id: f.newId, qty: 1 }]);
  await f.restart(f.old);
  assert.equal(f.store.seededDesign('feed-bin.json').id, f.oldId);
  assert.deepEqual(f.store.manifest(ship).cargo, [{ slot: 2, design_id: f.newId, qty: 1 }]);
  const result = f.store.transaction(() => f.store.retypeCargo(f.newId, f.newId));
  assert.deepEqual(result.moved, []);
  assert.deepEqual(f.store.manifest(ship).cargo, [{ slot: 2, design_id: f.newId, qty: 1 }]);
});
