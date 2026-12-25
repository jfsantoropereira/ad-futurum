// Load refusals say what did not fit, by how much, against what limit, and
// which piece: the one being added (PLAYTEST.md B1, B2).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { makeGame } from '../game.js';
import { designContent, makeDesign } from '../input.js';
import { computeDesign } from '../../shared/design.js';
import { MAX_KEEP_OUT_M, requirePlotRoom } from '../landing.js';
import { seedSeason0 } from '../season0.js';
import { openStore } from '../storage.js';
import { PALLET, STARSHIP } from '../../shared/constants.js';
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
  const dir = await mkdtemp(path.join(parent, 'adf-play-cargo-'));
  const store = openStore(dir, 7);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  seedSeason0(store, path.join(root, 'content/season0'));
  const game = makeGame(store, { emit() {} }, () => 'http://test');
  const stock = (file) => store.seededDesign(file).id;
  const own = (player, design) => {
    const entry = makeDesign({ format: 'adf/0', ...design });
    store.transaction(() => store.putDesign(player.id, entry));
    return entry.id;
  };
  return { store, game, stock, own };
}

const refused = async (promise) => {
  try { await promise; } catch (error) { return error; }
  assert.fail('expected a refusal');
};
// The Kestrel as it shipped before Season 0 dropped it: a player's old copy of it is still refused by name.
const kestrelDesign = JSON.parse(readFileSync(path.join(root, 'server/test/fixtures/adf0/aircraft.json'), 'utf8'));
const box = (name, size, material = 'aluminum') => ({ name, kind: 'structure', parts: [{ type: 'box', size, material }] });
// The stock reactor at another power: its keep-out is 100 m x sqrt(P / 10 kW).
function reactor(name, power_w) {
  const design = JSON.parse(readFileSync(path.join(root, 'content/season0/reactor-unit.json'), 'utf8'));
  design.name = name;
  design.parts.find(({ type }) => type === 'reactor').power_w = power_w;
  return design;
}

test('the stock reactor on an empty ship: plot_full says it can never ship, keep-out against the plot (B1, B2)', async (t) => {
  const { store, game, stock } = await fixture(t);
  const player = store.createPlayer('Reactor Hopeful');
  const error = await refused(game.setCargo(player, stock('reactor-unit.json'), { add: 1 }));
  assert.equal(error.status, 409);
  assert.equal(error.message, 'plot_full');
  assert.equal(error.field, 'design_id');
  assert.deepEqual(error.failures, [{ design_id: stock('reactor-unit.json'), qty: 1, reason: 'plot_full' }]);
  assert.equal(error.detail.keep_out_m, 200);
  assert.equal(error.detail.max_keep_out_m, MAX_KEEP_OUT_M);
  assert.equal(MAX_KEEP_OUT_M, 59);
  assert.equal(error.detail.can_ship, false);
  assert.equal(error.detail.plot_side_m, 120);
  assert.match(error.reason, /can never ship: its keep-out radius of 200 m does not fit a 120 m landing plot, which takes keep-outs up to 59 m/);
});

test('a rover that forces a lane names the reactor aboard it leaves without room, and the room left (B2)', async (t) => {
  const { store, game, stock, own } = await fixture(t);
  const player = store.createPlayer('Lane Maker');
  const small = own(player, reactor('Small reactor', 3400));
  await game.setCargo(player, small, { add: 1 });
  const buggy = stock('starter-buggy.json');
  const error = await refused(game.setCargo(player, buggy, { add: 1 }));
  assert.equal(error.message, 'plot_full');
  assert.equal(error.detail.design_id, buggy);
  assert.equal(error.detail.unplaced_design_id, small);
  assert.equal(error.detail.can_ship, true);
  assert.equal(error.detail.lane, true);
  assert.equal(error.detail.unplaced_keep_out_m, 58.31);
  assert.ok(error.detail.room_keep_out_m < 58.31 && error.detail.room_keep_out_m > 0, String(error.detail.room_keep_out_m));
  assert.match(error.reason, /^adding it leaves Small reactor \(keep-out 58\.31 m\) without room on the 120 m plot: a lane kept open for machines to drive leaves room for keep-outs up to [\d.]+ m$/);
  // The same reactor alone still fits: the cause is the lane, not the reactor.
  assert.equal((await game.manifest(player)).plot.fits, true);
});

test('a plot filled by count says how many pieces it lays out (B2)', async (t) => {
  const { store, game, stock } = await fixture(t);
  const player = store.createPlayer('Many Arrays');
  const fold = stock('fold-array.json');
  const { plot } = await game.setCargo(player, fold, { add: 1 });
  const fits = 1 + plot.more[0].qty;
  await game.setCargo(player, fold, { qty: fits });
  const error = await refused(game.setCargo(player, fold, { add: 1 }));
  assert.equal(error.message, 'plot_full');
  assert.equal(error.detail.unplaced_design_id, fold);
  assert.equal(error.detail.pieces, fits + 1);
  assert.equal(error.detail.placed, fits);
  assert.equal(error.reason, `no room left on the 120 m plot: ${fits} of the ${fits + 1} pieces would be laid out`);
});

test('footprint, height, mass and piece limits carry the numbers and name the piece being added (B2)', async (t) => {
  const { store, game, stock, own } = await fixture(t);
  const player = store.createPlayer('Packer');

  // Wider than the bay: never fits, with its stowed size against the bay's.
  const wide = own(player, box('Wide slab', [9, 0.2, 9]));
  let error = await refused(game.setCargo(player, wide, { add: 1 }));
  assert.equal(error.message, 'footprint');
  assert.equal(error.field, 'design_id');
  assert.deepEqual({ ...error.detail }, { design_id: wide, adding: 1, slot: 'bay', stowed_length_m: 9, stowed_height_m: 0.2, stowed_width_m: 9,
    space_diameter_m: STARSHIP.bay_diameter_m, space_height_m: STARSHIP.bay_height_m, pieces_aboard: 0, fits_alone: false, can_ship: false });
  assert.match(error.reason, /^it can never ship: stowed it is 9 x 9 m and 0\.2 m high, which fits the bay \(8 m across, 17\.24 m high\) in no orientation$/);

  // Mass: payload, what is aboard, what is added, by how much over.
  const heavy = own(player, box('Heavy block', [2, 2, 2], 'steel'));
  const block = (await game.setCargo(player, heavy, { add: 1 })).mass_kg;
  const copies = Math.floor(STARSHIP.payload_kg / block);
  await game.setCargo(player, heavy, { qty: copies });
  error = await refused(game.setCargo(player, heavy, { add: 1 }));
  assert.equal(error.message, 'mass');
  assert.equal(error.detail.payload_kg, STARSHIP.payload_kg);
  assert.ok(Math.abs(error.detail.aboard_kg - copies * block) < 0.02);
  assert.ok(Math.abs(error.detail.over_kg - ((copies + 1) * block - STARSHIP.payload_kg)) < 0.02);
  assert.match(error.reason, /^the bay carries at most 100000 kg: /);
  await game.setCargo(player, heavy, { qty: 0 });

  // Piece limit of the ship.
  const crate = own(player, box('Crate', [0.002, 0.002, 0.002]));
  await game.setCargo(player, crate, { qty: STARSHIP.max_pieces });
  error = await refused(game.setCargo(player, crate, { add: 2 }));
  assert.equal(error.message, 'piece_limit');
  assert.deepEqual(error.detail, { design_id: crate, adding: 2, max_pieces: STARSHIP.max_pieces, pieces_aboard: STARSHIP.max_pieces });
  assert.equal(error.reason, `a ship takes at most ${STARSHIP.max_pieces} pieces: ${STARSHIP.max_pieces} aboard plus 2`);
  await game.setCargo(player, crate, { qty: 0 });

  // Pallets: a piece too tall for every pallet says it fits the bay instead, and how many slots were tried.
  await game.setManifestMode(player, 'pallets');
  const tower = stock('solar-tower.json');
  error = await refused(game.setCargo(player, tower, { add: 1 }));
  assert.equal(error.message, 'height');
  assert.equal(error.detail.slot, 0);
  assert.equal(error.detail.slots_tried, PALLET.count);
  assert.equal(error.detail.fits_alone, false);
  assert.equal(error.detail.fits_bay_alone, true);
  assert.equal(error.detail.space_height_m, Math.round(PALLET.load_height_m * 100) / 100);
  assert.match(error.reason, /in no orientation; it fits the bay: set the ship to bay mode while it is empty$/);
  assert.equal(error.failures.length, PALLET.count);
});

test('when packing leaves out a piece already aboard, the refusal is about the piece being added (B2)', async (t) => {
  const { store, game, own } = await fixture(t);
  const player = store.createPlayer('Floor Filler');
  // Two tall tiles that each take the bay floor and cannot stack under its roof: the
  // packer keeps the larger, new one and leaves the one aboard out.
  const tile = (name, height) => ({ name, kind: 'structure', parts: [{ type: 'box', size: [5.6, height, 5.6], material: 'aluminum', shell: 0.005 }] });
  const aboard = own(player, tile('Tall tile', 9));
  await game.setCargo(player, aboard, { add: 1 });
  const taller = own(player, tile('Taller tile', 9.5));
  const error = await refused(game.setCargo(player, taller, { add: 1 }));
  assert.equal(error.message, 'footprint');
  assert.deepEqual(error.failures.map(({ design_id }) => design_id), [aboard]);
  assert.equal(error.detail.design_id, taller);
  assert.equal(error.detail.unplaced_design_id, aboard);
  assert.equal(error.detail.fits_alone, true);
  assert.equal(error.detail.pieces_aboard, 1);
  assert.equal(error.reason, 'no space in the bay beside what is aboard: with it, Tall tile no longer fits');
});

test('the Season 0 Kestrel refused by id says why (B2)', async (t) => {
  const { store, game, own } = await fixture(t);
  const player = store.createPlayer('Flyer');
  const error = await refused(game.setCargo(player, own(player, kestrelDesign), { add: 1 }));
  assert.equal(error.message, 'folding_required');
  assert.equal(error.field, 'design_id');
  assert.match(error.reason, /Kestrel revision was shipped disassembled and has no stowed geometry here, so it can never be loaded/);
});

test('the room a lane leaves is the room the layout gives, on its 0.5 m grid; a keep-out of that size fits (round 2, 8)', async (t) => {
  const { store, game, stock, own } = await fixture(t);
  const buggy = stock('starter-buggy.json');
  const tryWith = async (name, power_w) => {
    const player = store.createPlayer(name);
    await game.setCargo(player, own(player, reactor(name, power_w)), { add: 1 });
    try { await game.setCargo(player, buggy, { add: 1 }); return null; } catch (error) { return error; }
  };
  const over = await tryWith('Over', 3100);
  assert.equal(over.detail.unplaced_keep_out_m, 55.68);
  assert.equal(over.detail.room_keep_out_m, 55.5);
  assert.match(over.reason, /leaves room for keep-outs up to 55\.5 m$/);
  // A reactor trimmed to the stated room (keep-out 55.498 m) goes aboard with the buggy.
  assert.equal(await tryWith('Trimmed', 3080), null);
});

test('a plot full of machines and things they come to says no room left, not that the lane leaves 0 m (round 2, 8)', async (t) => {
  const { store, stock, own } = await fixture(t);
  // The hold as requirePlotRoom sees it (mass and packing are checked before it): machines fill the lane zone.
  const carrier = own(store.createPlayer('Hauler'), JSON.parse(readFileSync(path.join(root, 'server/test/fixtures/adf0/carrier.json'), 'utf8'))), bin = stock('feed-bin.json');
  const cargo = [{ design_id: bin, slot: -1, qty: 20 }, { design_id: carrier, slot: -1, qty: 220 }];
  let error;
  try { requirePlotRoom(store, cargo, carrier, 1, () => 'Carrier'); } catch (caught) { error = caught; }
  assert.equal(error.message, 'plot_full');
  assert.equal(error.detail.lane, true);
  assert.equal(error.detail.room_keep_out_m, 0);
  assert.doesNotMatch(error.reason, /lane/);
  assert.match(error.reason, /^no room left on the 120 m plot: \d+ of the 240 pieces would be laid out$|^adding it leaves .* without room on the 120 m plot$/);
});

test('pallets with "any": a piece no pallet can take is told why by an empty pallet, not by a full one (round 2, 9)', async (t) => {
  const { store, game, stock, own } = await fixture(t);
  const player = store.createPlayer('Pallet Filler');
  await game.setManifestMode(player, 'pallets');
  const crate = own(player, box('Crate', [0.002, 0.002, 0.002]));
  await game.setCargo(player, crate, { add: PALLET.max_pieces }, 0);
  const error = await refused(game.setCargo(player, stock('solar-tower.json'), { add: 1 }));
  assert.equal(error.message, 'height');
  assert.equal(error.detail.slot, 1);
  assert.equal(error.detail.fits_bay_alone, true);
  assert.equal(error.detail.slots_tried, PALLET.count);
  assert.match(error.reason, /fits pallet 1 .* in no orientation; it fits the bay/);
  assert.deepEqual(error.failures.map(({ slot, reason }) => [slot, reason]), [[0, 'piece_limit'], ...[1, 2, 3, 4, 5].map((slot) => [slot, 'height'])]);
});

test('a piece aboard that can never pack is named, not the piece being added (round 2, 10a)', async (t) => {
  const { store, game, own } = await fixture(t);
  const player = store.createPlayer('Blocked Hold');
  const ship = store.ship(player.id, 1).id;
  // Written straight to the hold, as an older server could: the folded Kestrel, then an invalid design.
  const kestrel = own(player, kestrelDesign);
  store.transaction(() => store.setCargo(ship, kestrel, -1, 1));
  const crate = own(player, box('Small crate', [0.5, 0.5, 0.5]));
  let error = await refused(game.setCargo(player, crate, { add: 1 }));
  assert.equal(error.message, 'folding_required');
  assert.equal(error.detail.design_id, crate);
  assert.equal(error.detail.unplaced_design_id, kestrel);
  assert.equal(error.reason, `Kestrel (${kestrel}) aboard is the Season 0 Kestrel revision that has no stowed geometry, so nothing more can be loaded in the bay: unload it there`);
  store.transaction(() => store.setCargo(ship, kestrel, -1, 0));
  const broken = { format: 'adf/0', name: 'Broken', kind: 'structure', parts: [{ type: 'box', size: [0, 1, 1], material: 'aluminum' }] };
  const content = designContent(broken);
  store.transaction(() => { store.putDesign(player.id, { ...content, stats: computeDesign(broken), name: 'Broken' }); store.setCargo(ship, content.id, -1, 1); });
  error = await refused(game.setCargo(player, crate, { add: 1 }));
  assert.equal(error.message, 'invalid_design');
  assert.equal(error.detail.unplaced_design_id, content.id);
  assert.match(error.reason, /^Broken \([0-9a-f]{12}\) aboard fails current validation, so nothing more can be loaded in the bay: unload it there$/);
});

test('copies that do not fit beside each other, and a lone piece over the work limit, are told so (round 2, 10b)', async (t) => {
  const { store, game, own } = await fixture(t);
  const player = store.createPlayer('Copies');
  const tile = own(player, { name: 'Tall tile', kind: 'structure', parts: [{ type: 'box', size: [5.6, 9, 5.6], material: 'aluminum', shell: 0.005 }] });
  let error = await refused(game.setCargo(player, tile, { add: 2 }));
  assert.equal(error.message, 'footprint');
  assert.equal(error.reason, 'the bay takes 1 of the 2 copies: the rest do not fit beside them');
  // Six hundred parts round a 7 m box: the off-centre search for one copy alone uses up its work limit.
  const bulky = own(player, { name: 'Bulky', kind: 'structure', parts: [
    { type: 'box', material: 'fabric', size: [0.002, 0.002, 0.002], array: { count: [599, 1, 1], step: [0.003, 0, 0] } },
    { type: 'box', material: 'fabric', shell: 0.001, size: [7, 7, 7] }] });
  error = await refused(game.setCargo(player, bulky, { add: 1 }));
  assert.equal(error.message, 'packing_budget');
  assert.equal(error.reason, 'it can never ship: the search for an off-centre fit in the bay reached its work limit before it found one');
  assert.equal(error.detail.fits_alone, false);
  const listed = await game.get(bulky, player);
  assert.deepEqual([listed.can_ship, listed.cannot_ship.code], [false, 'packing_budget']);
});

test('over_kg comes from the exact masses and is never zero or less (round 2, 10c)', async (t) => {
  const { store, game, own } = await fixture(t);
  const player = store.createPlayer('Heavy Loader');
  const cube = (name, side) => ({ format: 'adf/0', name, kind: 'structure', parts: [{ type: 'box', size: [side, side, side], material: 'steel' }] });
  const mass = (side) => computeDesign(cube('x', side)).mass_kg;
  const first = own(player, cube('First block', 1.5));
  await game.setCargo(player, first, { add: 1 });
  // A second block that puts the bay over by less than half a hundredth of a kilogram.
  const target = STARSHIP.payload_kg - mass(1.5);
  let lo = 1, hi = 3;
  for (let i = 0; i < 200 && !(mass(hi) > target && mass(hi) - target < 0.004); i++) {
    const mid = (lo + hi) / 2;
    if (mass(mid) > target) hi = mid; else lo = mid;
  }
  assert.ok(mass(hi) > target && mass(hi) - target < 0.004, String(mass(hi) - target));
  const second = own(player, cube('Second block', hi));
  const error = await refused(game.setCargo(player, second, { add: 1 }));
  assert.equal(error.message, 'mass');
  assert.equal(error.detail.over_kg, 0.01);
  assert.match(error.reason, / is 0\.01 kg over$/);
});

test('over_kg is the exact excess rounded up, not a hundredth more from float noise', async (t) => {
  const { store, game, own } = await fixture(t);
  const player = store.createPlayer('Exact Loader');
  const cube = (name, side) => ({ format: 'adf/0', name, kind: 'structure', parts: [{ type: 'box', size: [side, side, side], material: 'steel' }] });
  const mass = (side) => computeDesign(cube('x', side)).mass_kg;
  const first = own(player, cube('First block', 1.5));
  await game.setCargo(player, first, { add: 1 });
  // A second block that puts the bay over by a tenth of a kilogram and a few billionths.
  const target = STARSHIP.payload_kg - mass(1.5) + 0.1;
  let lo = 1, hi = 3;
  for (let i = 0; i < 200 && !(mass(hi) >= target && mass(hi) - target < 1e-8); i++) {
    const mid = (lo + hi) / 2;
    if (mass(mid) >= target) hi = mid; else lo = mid;
  }
  assert.ok(mass(hi) >= target && mass(hi) - target < 1e-8, String(mass(hi) - target));
  const error = await refused(game.setCargo(player, own(player, cube('Second block', hi)), { add: 1 }));
  assert.equal(error.message, 'mass');
  assert.equal(error.detail.over_kg, 0.1);
});

// Like the replay's "Aspen MegaSun" (round 3): 256 panels that stow in an 8 m stack and spread to 95 m on Mars.
function megaSun() {
  const parts = [];
  for (let i = 0; i < 16; i++) for (let k = 0; k < 16; k++) parts.push({ type: 'solar_panel', size: [5.4, 5.4], tech: 'silicon',
    pos: [(i - 8) * 6, 1, (k - 8) * 6], stowed: { pos: [0, 0.02 + (i * 16 + k) * 0.04, 0], rot: [0, 0, 0] } });
  return { name: 'Mega sun', kind: 'structure', parts };
}

test('a piece that can never ship is refused for that first, whatever else the load meets (round 3, 2)', async (t) => {
  const { store, game, own } = await fixture(t);
  const player = store.createPlayer('Full Bay');
  const mega = own(player, megaSun());
  // The bay's floor is taken: alone, the stack would still meet footprint.
  const tile = own(player, { name: 'Floor tile', kind: 'structure', parts: [{ type: 'box', size: [5.6, 17, 5.6], material: 'aluminum', shell: 0.005 }] });
  await game.setCargo(player, tile, { add: 1 });
  let error = await refused(game.setCargo(player, mega, { add: 1 }));
  assert.equal(error.message, 'plot_full');
  assert.match(error.reason, /^it can never ship: its keep-out radius of 71\.7 m does not fit a 120 m landing plot/);
  assert.deepEqual(error.detail, { design_id: mega, adding: 1, can_ship: false, plot_side_m: 120, keep_out_m: 71.7, max_keep_out_m: 59 });
  assert.deepEqual(error.failures, [{ design_id: mega, qty: 1, reason: 'plot_full' }]);
  // At the ship's piece limit too.
  await game.setCargo(player, tile, { qty: 0 });
  const crate = own(player, box('Crate', [0.002, 0.002, 0.002]));
  await game.setCargo(player, crate, { qty: STARSHIP.max_pieces });
  error = await refused(game.setCargo(player, mega, { add: 1 }));
  assert.equal(error.message, 'plot_full');
  // And design_save and design_get said the same at once.
  const saver = store.createPlayer('Saver');
  const saved = game.save(saver, { format: 'adf/0', ...megaSun(), name: 'Saved mega sun' });
  assert.equal(saved.can_ship, false);
  assert.equal(saved.cannot_ship.code, 'plot_full');
  assert.deepEqual((await game.get(saved.id, saver)).cannot_ship, saved.cannot_ship);
});

test('a piece heavier than a ship carries is refused with its own mass, not a sum with what is aboard', async (t) => {
  const { store, game, own } = await fixture(t);
  const player = store.createPlayer('Too Heavy');
  const cube = (name, side) => ({ format: 'adf/0', name, kind: 'structure', parts: [{ type: 'box', size: [side, side, side], material: 'steel' }] });
  await game.setCargo(player, own(player, cube('Light block', 1)), { add: 1 });
  const heavy = cube('Heavy block', 2.5);
  const mass = computeDesign(heavy).mass_kg;
  assert.ok(mass > STARSHIP.payload_kg, String(mass));
  const error = await refused(game.setCargo(player, own(player, heavy), { add: 2 }));
  assert.equal(error.message, 'mass');
  assert.match(error.reason, /^it can never ship: its [\d.]+ kg is more than a ship carries \(100000 kg\)$/);
  assert.deepEqual(error.detail, { design_id: error.detail.design_id, adding: 2, can_ship: false, mass_kg: Math.round(mass * 100) / 100, payload_kg: STARSHIP.payload_kg });
});
