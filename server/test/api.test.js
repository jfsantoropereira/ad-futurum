import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { computeDesign } from '../../shared/design.js';
import { ECON, PALLET, STARSHIP } from '../../shared/constants.js';
import { makeGame } from '../game.js';
import { buildAdf1, fixture, root, sample, sampleAdf1 } from './fixture.js';

const box = (name, size = [1, 1, 1], material = 'aluminum') => ({
  format: 'adf/0', name, kind: 'structure', parts: [{ type: 'box', size, material }],
});

// Refusals also carry field, reason and detail (server/test/play-cargo-load.test.js checks those).
const codeAndFailures = ({ error, failures }) => ({ error, failures });

test('sessions, bearer keys, ship destination, catalog and persistent world', async (t) => {
  const f = await fixture(t, { publicUrl: 'https://colony.example/' });
  const initial = await f.json('/api/world');
  assert.equal(initial.season, 1);
  assert.equal(Date.parse(initial.window.closes_at) - Date.parse(initial.window.opens_at), 7 * 86400000);
  assert.deepEqual(initial.ships, { jezero: 0, korolev: 0 });
  const { token, player } = await f.signup('Rover_1');
  assert.match(token, /^adfs_[A-Za-z0-9_-]{43}$/);
  for (const [name, status, error] of [['rover_1', 409, 'name_taken'], ['FOUNDER', 409, 'name_reserved'], ['?', 400, 'bad_name'],
    ['Rover\n', 400, 'bad_name'], [' rover_1 ', 409, 'name_taken'], ['founder', 409, 'name_reserved']]) {
    assert.equal((await f.json('/api/auth/signup', { method: 'POST', body: { name, password: 'long enough pw' } }, status)).error, error);
  }
  assert.deepEqual(await f.json('/api/session', { method: 'POST', body: { name: 'Old way' } }, 410), { error: 'use_signup' });
  await f.json('/api/me', {}, 401);
  await f.json('/api/me', { token: 'wrong' }, 401);
  const me = await f.json('/api/me', { token });
  const created = me.ships[0].created_at;
  assert.deepEqual(me, {
    player, site: 'jezero', auth: 'session',
    ships: [1, 2, 3].map((number) => ({
      number, salvo: 1, status: 'loading', site: 'jezero', mode: 'bay', version: 0, pieces: 0, created_at: created,
      launched_at: null, launched_at_ms: null, lands_at: null, lands_at_ms: null,
    })),
    cooldown: { active: false, next_salvo_at: null, next_salvo_at_ms: null, cooldown_days: 7, transit_seconds: 300 },
    account: { password: true, claimed: true, providers: [], created_at: created },
    mcp: { url: 'https://colony.example/mcp', key: null, command: null, link: null, keys: [] },
  });
  assert.equal(me.balance_J, undefined);
  assert.equal(ECON.start_balance_J, undefined);
  await f.json('/api/me', { method: 'PATCH', token, body: { site: 'earth' } }, 400);
  const changed = await f.json('/api/me', { method: 'PATCH', token, body: { site: 'korolev' } });
  assert.equal(changed.site, 'korolev');
  assert.equal(changed.ships[0].site, 'korolev');
  const world = await f.json('/api/world');
  assert.equal(world.players, 1);
  // Ships with nothing in the hold do not fly and are not counted.
  assert.deepEqual(world.ships, { jezero: 0, korolev: 0 });
  const catalog = await f.json('/api/catalog');
  assert.equal(catalog.materials.aluminum.density, 2700);
  assert.deepEqual(catalog.constants.STARSHIP, STARSHIP);
  assert.deepEqual(catalog.constants.PALLET, PALLET);
  await f.close();
  await f.start({ windowDays: 1 });
  assert.deepEqual((await f.json('/api/world')).window, initial.window);
  assert.deepEqual(await f.json('/api/me', { token }), changed);
});

test('canonical design ids, ownership, publishing, replacement and deletion', async (t) => {
  const f = await fixture(t);
  const alice = await f.signup('Alice');
  const bob = await f.signup('Bob');
  const design = box('Tiny');
  const validated = await f.json('/api/designs/validate', { method: 'POST', body: { design } });
  // Beside the stats: whether it could ship and its keep-out (play-cargo-ship.test.js).
  const { can_ship, keep_out_m, ...validatedStats } = validated;
  assert.deepEqual([can_ship, keep_out_m], [true, 0.71]);
  assert.deepEqual(validatedStats, computeDesign(design));
  await f.json('/api/designs', { method: 'POST', body: { design } }, 401);
  const save = (token, design) => f.json('/api/designs', { method: 'POST', token, body: { design, stats: { mass_kg: 0 } } });
  const a = await save(alice.token, design);
  const canonical = '{"format":"adf/0","kind":"structure","name":"Tiny","parts":[{"material":"aluminum","size":[1,1,1],"type":"box"}]}';
  assert.equal(a.id, createHash('sha256').update(canonical).digest('hex').slice(0, 12));
  assert.deepEqual(a.stats, validatedStats);
  const same = { parts: [{ size: [1, 1, 1], material: 'aluminum', type: 'box' }], name: 'Tiny', kind: 'structure', format: 'adf/0' };
  assert.equal((await save(bob.token, same)).id, a.id);
  const b = await f.json(`/api/designs/${a.id}`, { token: bob.token });
  assert.deepEqual(b.owner, bob.player);
  assert.equal(b.published, false);
  const published = await f.json(`/api/designs/${a.id}/publish`, { method: 'POST', token: alice.token });
  assert.deepEqual(published.owner, alice.player);
  assert.equal(published.published, true);
  await save(alice.token, design);
  const list = await f.json(`/api/designs?owner=${alice.player.id}&published=1`);
  assert.deepEqual(list.designs.map(({ id }) => id), [a.id]);
  await f.json('/api/designs?owner=me', {}, 401);
  const mine = await f.json('/api/designs?owner=me&limit=1', { token: bob.token });
  assert.deepEqual(mine.designs[0].owner, bob.player);
  const changed = await save(alice.token, box('Tiny', [0.8, 1, 1]));
  assert.notEqual(changed.id, a.id);
  assert.equal((await f.json('/api/designs?owner=me', { token: alice.token })).designs[0].id, changed.id);
  await f.json(`/api/designs/${changed.id}`, { method: 'DELETE', token: bob.token }, 404);
  assert.equal((await f.request(`/api/designs/${changed.id}`, { method: 'DELETE', token: alice.token })).status, 204);
  await f.json(`/api/designs/${changed.id}`, {}, 404);
});

test('manifest constraints, retained revisions, SSE and transactional errors', async (t) => {
  const f = await fixture(t);
  const { token } = await f.signup('Packer');
  assert.equal((await f.request('/api/events?token=' + token)).status, 401);
  const events = await f.eventStream(token);
  assert.match(events.headers.get('content-type'), /^text\/event-stream/);
  const reader = events.body.getReader();
  t.after(() => reader.cancel().catch(() => {}));
  let stream = '';
  async function frame() {
    while (!stream.includes('\n\n')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      stream += Buffer.from(value).toString();
    }
    const delimiter = stream.indexOf('\n\n');
    const next = stream.slice(0, delimiter);
    stream = stream.slice(delimiter + 2);
    return next;
  }
  assert.equal(await frame(), ': connected');

  const save = (design) => f.json('/api/designs', { method: 'POST', token, body: { design } });
  const set = (id, qty, status = 200) => f.json('/api/manifest/items', { method: 'POST', token, body: { design_id: id, qty } }, status);
  const get = () => f.json('/api/manifest', { token });
  const design = { ...sampleAdf1, name: 'Manifest rover' };
  const narrower = { ...design, params: { ...(design.params ?? {}), wheel_r: 0.24 } };
  for (const version of [design, narrower]) await buildAdf1(version);
  const rover = await save(design);
  assert.equal(await frame(), `event: design\ndata: ${JSON.stringify({ id: rover.id, name: design.name })}`);
  assert.equal((await set(rover.id, 1, 409)).error, 'unproved_vehicle');
  f.proveDesign(rover.id);
  const manifest = await set(rover.id, 2);
  assert.equal(await frame(), 'event: manifest\ndata: {"ship":1,"version":1}');
  assert.equal(manifest.version, 1);
  assert.equal(manifest.fits, true);
  assert.equal(manifest.mode, 'bay');
  assert.equal(manifest.slots, undefined);
  assert.equal(manifest.items[0].qty, 2);
  assert.equal(manifest.mass_kg, rover.stats.mass_kg * 2);
  assert.equal(manifest.cost_J, rover.stats.cost_J * 2);
  assert.equal(manifest.balance_J, undefined);
  assert.equal(manifest.balance_after_J, undefined);
  assert.equal(manifest.placements.length, 2);
  assert.ok(manifest.placements.every(({ tilt }) => tilt === 'none'));
  const replacement = await save(narrower);
  assert.notEqual(replacement.id, rover.id);
  assert.equal((await get()).items[0].design_id, rover.id);
  assert.equal((await f.json(`/api/designs/${rover.id}`, { token })).id, rover.id);

  const heavy = await save(box('Heavy', [5, 5, 5], 'steel'));
  const costly = await save(box('Costly', [4, 3, 4], 'titanium'));
  const oversized = await save(box('Oversized', [8, 0.01, 8], 'hdpe'));
  assert.deepEqual(codeAndFailures(await set(heavy.id, 1, 409)), {
    error: 'mass', failures: [{ design_id: heavy.id, qty: 1, reason: 'mass' }],
  });
  assert.equal((await set(costly.id, 1, 409)).error, 'mass');
  assert.equal((await set(costly.id, 0)).mass_kg, manifest.mass_kg);
  const expensive = await save(box('Expensive', [3, 1, 3], 'titanium'));
  assert.ok((await set(expensive.id, 1)).cost_J > 1e13);
  await set(expensive.id, 0);
  assert.equal((await set(oversized.id, 1, 409)).error, 'footprint');
  await set(rover.id, 1.5, 400);
  // The expensive load and unload were two changes.
  assert.deepEqual(await get(), { ...manifest, version: manifest.version + 2 });
  assert.deepEqual((await f.json(`/api/manifest/items/${rover.id}`, { method: 'DELETE', token })).items, []);
  await f.json(`/api/designs/${rover.id}`, {}, 404);
  assert.equal((await f.json('/api/me', { token })).balance_J, undefined);
});

test('relative changes apply to what the server holds and every change bumps the version', async (t) => {
  const f = await fixture(t);
  const { token } = await f.signup('Relative');
  const events = await f.eventStream(token);
  const reader = events.body.getReader();
  t.after(() => reader.cancel().catch(() => {}));
  let stream = '';
  const versions = [];
  async function drain() {
    // read whatever frames have arrived; the server writes them before it answers
    for (;;) {
      const chunk = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r(null), 150))]);
      if (!chunk) break;
      stream += Buffer.from(chunk.value).toString();
    }
    for (const m of stream.matchAll(/event: manifest\ndata: (\{.*\})/g)) versions.push(JSON.parse(m[1]).version);
    stream = '';
  }
  const { id } = await f.json('/api/designs', { method: 'POST', token, body: { design: box('Crate', [0.5, 0.5, 0.5], 'aluminum') } });
  const post = (body, status = 200) => f.json('/api/manifest/items', { method: 'POST', token, body: { design_id: id, ...body } }, status);
  const get = () => f.json('/api/manifest', { token });
  const shelf = (m) => m.items.map(({ slot, qty }) => [slot, qty]);

  assert.equal((await get()).version, 0);
  await f.json('/api/manifest', { method: 'PATCH', token, body: { mode: 'pallets' } });
  assert.equal((await get()).version, 1);
  // a request that changes nothing keeps the version
  assert.equal((await f.json('/api/manifest', { method: 'PATCH', token, body: { mode: 'pallets' } })).version, 1);

  // the stale-client case: one copy seen, another client sets four, the first adds one
  assert.deepEqual(shelf(await post({ add: 1, slot: 0 })), [[0, 1]]);
  assert.deepEqual(shelf(await post({ qty: 4, slot: 0 })), [[0, 4]]);
  const five = await post({ add: 1, slot: 0 });
  assert.deepEqual(shelf(five), [[0, 5]]);
  assert.equal(five.version, 4);
  assert.deepEqual(shelf(await post({ add: -2, slot: 0 })), [[0, 3]]);
  // "any" adds to the first slot that fits and removes from the highest first
  assert.deepEqual(shelf(await post({ add: 2, slot: 3 })), [[0, 3], [3, 2]]);
  assert.deepEqual(shelf(await post({ add: -3 })), [[0, 2]]);
  assert.deepEqual(shelf(await post({ add: 1 })), [[0, 3]]);
  // removal clamps at zero
  const cleared = await post({ add: -99, slot: 0 });
  assert.deepEqual(cleared.items, []);
  const v = cleared.version;
  assert.equal((await post({ add: -1, slot: 0 })).version, v);
  assert.equal((await post({ add: 0 })).version, v);
  // the same limits and failure codes, and a refusal leaves the version alone
  assert.deepEqual(codeAndFailures(await post({ add: 51, slot: 2 }, 409)), {
    error: 'piece_limit', failures: [{ design_id: id, qty: 51, reason: 'piece_limit', slot: 2 }],
  });
  assert.equal((await get()).version, v);
  await post({ add: 1, qty: 1 }, 400);
  await post({ add: 1.5 }, 400);
  await post({ add: '1' }, 400);
  await post({}, 400);
  await f.json('/api/manifest/items', { method: 'POST', token, body: { design_id: id, add: 1, slot: 0 } });
  assert.equal((await f.json(`/api/manifest/items/${id}`, { method: 'DELETE', token })).version, v + 2);

  await drain();
  // one event per change, each carrying the version it produced
  assert.deepEqual(versions, Array.from({ length: v + 2 }, (_, i) => i + 1));
});

test('pallet slots persist and requests target a slot or the ship total', async (t) => {
  const f = await fixture(t);
  const { token } = await f.signup('Pallets');
  const get = () => f.json('/api/manifest', { token });
  const mode = (mode, status) => f.json('/api/manifest', { method: 'PATCH', token, body: { mode } }, status);
  const save = (design) => f.json('/api/designs', { method: 'POST', token, body: { design } });
  const set = (id, qty, slot, status) => f.json('/api/manifest/items', {
    method: 'POST', token, body: { design_id: id, qty, slot },
  }, status);
  const { id } = await save(box('Cargo', [2, 2, 2], 'hdpe'));
  assert.equal((await get()).mode, 'bay');
  await set(id, 1, 0, 400);
  await mode('invalid', 400);
  const empty = await mode('pallets');
  assert.equal(empty.mode, 'pallets');
  assert.deepEqual(empty.ship.pallet, PALLET);
  assert.deepEqual(empty.slots, [0, 1, 2, 3, 4, 5].map((slot) => ({ slot, mass_kg: 0, cost_J: 0, fits: true })));
  await set(id, 1, 6, 400);
  await set(id, 1, 2);
  const filled = await set(id, 3, 'any'); // Two copies fill the remaining mass in slot 0.
  assert.deepEqual(filled.items.map(({ slot, qty }) => [slot, qty]), [[0, 2], [2, 1]]);
  assert.equal(filled.slots[0].mass_kg, 15200);
  assert.equal(filled.placements.filter(({ slot }) => slot === 0).length, 2);
  assert.deepEqual(await set(id, 3), filled);
  const spread = await set(id, 4);
  assert.deepEqual(spread.items.map(({ slot, qty }) => [slot, qty]), [[0, 2], [1, 1], [2, 1]]);
  await set(id, 3, 0, 409);
  assert.deepEqual(await mode('bay', 409), { error: 'unload_first' });
  assert.deepEqual(await get(), spread);
  const smaller = await set(id, 3, 'any');
  assert.deepEqual(smaller.items.map(({ slot, qty }) => [slot, qty]), [[0, 2], [1, 1]]);
  await f.close();
  await f.start();
  assert.deepEqual(await get(), smaller);
  const remove = (query = '') => f.json(`/api/manifest/items/${id}${query}`, { method: 'DELETE', token });
  assert.deepEqual((await remove('?slot=0')).items.map(({ slot }) => slot), [1]);
  assert.deepEqual((await remove()).items, []);
  assert.equal((await mode('bay')).mode, 'bay');
});

test('pallet load uses stowed geometry and returns slot-level failures', async (t) => {
  const f = await fixture(t);
  const { token } = await f.signup('Dome');
  const save = (design) => f.json('/api/designs', { method: 'POST', token, body: { design } });
  const set = (id, qty, slot, status) => f.json('/api/manifest/items', {
    method: 'POST', token, body: { design_id: id, qty, slot },
  }, status);
  await f.json('/api/manifest', { method: 'PATCH', token, body: { mode: 'pallets' } });
  const dome = { name: 'Inflatable dome', kind: 'structure', parts: [{
    type: 'hemisphere', material: 'fabric', shell: 0.004, radius: 4.5,
    stowed: { pos: [0, 0.25, 0], size: [2, 0.5, 2] },
  }] };
  const { id, stats } = await save(dome);
  assert.deepEqual(stats.bbox.size, [9, 4.5, 9]);
  const packed = await set(id, 2, 4);
  assert.deepEqual(packed.items[0].size, [2, 0.5, 2]);
  assert.equal(packed.slots[4].cost_J, 2 * stats.cost_J);
  assert.ok(packed.placements.every(({ slot }) => slot === 4));
  const tall = await save(box('Tall', [3, 4, 3], 'insulation'));
  const failed = await set(tall.id, 1, 'any', 409);
  assert.equal(failed.error, 'height');
  assert.deepEqual(failed.failures, [0, 1, 2, 3, 4, 5].map((slot) => ({
    slot, reason: 'height', design_id: tall.id, qty: 1,
  })));
  const tooWide = await save(box('Too wide', [9, 0.01, 9], 'hdpe'));
  assert.equal((await set(tooWide.id, 1, 4, 409)).error, 'footprint');
  assert.deepEqual(await f.json('/api/manifest', { token }), packed);
});

test('piece caps apply to a bay, each pallet and the whole ship', async (t) => {
  const f = await fixture(t);
  const { token } = await f.signup('Thin cargo');
  const save = (name) => f.json('/api/designs', {
    method: 'POST', token, body: { design: box(name, [0.002, 0.002, 0.002], 'fabric') },
  });
  const { id } = await save('Tiny cargo');
  const other = await save('Other tiny cargo');
  const set = (id, qty, slot, status) => f.json('/api/manifest/items', {
    method: 'POST', token, body: { design_id: id, qty, slot },
  }, status);
  const get = () => f.json('/api/manifest', { token });
  assert.equal((await set(id, 1001, undefined, 409)).error, 'piece_limit');
  assert.equal((await set(id, STARSHIP.max_pieces)).placements.length, STARSHIP.max_pieces);
  assert.equal((await set(other.id, 1, undefined, 409)).error, 'piece_limit');
  await set(id, 0);
  await f.json('/api/manifest', { method: 'PATCH', token, body: { mode: 'pallets' } });
  assert.equal((await set(id, PALLET.max_pieces, 0)).placements.length, PALLET.max_pieces);
  assert.deepEqual(codeAndFailures(await set(other.id, 1, 0, 409)), {
    error: 'piece_limit', failures: [{ design_id: other.id, qty: 1, slot: 0, reason: 'piece_limit' }],
  });
  assert.equal((await set(id, 2 * PALLET.max_pieces)).items[1].slot, 1);
  await set(id, PALLET.max_pieces, 2);
  await set(id, PALLET.max_pieces, 3);
  await set(id, STARSHIP.max_pieces - 4 * PALLET.max_pieces, 4);
  assert.equal((await set(other.id, 1, 5, 409)).error, 'piece_limit');
  assert.equal((await get()).placements.length, STARSHIP.max_pieces);
});

test('pallet deck mass is reserved from the load allowance', async (t) => {
  const f = await fixture(t);
  const { token } = await f.signup('Deck');
  const { ship: { pallet } } = await f.json('/api/manifest', { token });
  assert.equal(pallet.deck_mass_kg, Math.PI * 4 ** 2 * 25);
  assert.equal(pallet.payload_kg, 100000 / 6 - pallet.deck_mass_kg);
  await f.json('/api/manifest', { method: 'PATCH', token, body: { mode: 'pallets' } });
  const { id } = await f.json('/api/designs', {
    method: 'POST', token, body: { design: box('Over deck limit', [2, 1, 1.02], 'steel') },
  });
  const rejected = await f.json('/api/manifest/items', {
    method: 'POST', token, body: { design_id: id, qty: 1, slot: 0 },
  }, 409);
  assert.equal(rejected.error, 'mass');
});

test('manifest reads reuse cached placements and only repack changed pallets', async () => {
  const player = { id: 'player' };
  let site = 'jezero';
  const summary = JSON.stringify({ name: 'Tiny', mass_kg: 2700, cost_J: 1, parts_count: 1, cargo: { size: [1, 1, 1] } });
  const rows = [{ design_id: '000000000001', qty: 1, slot: 0 }, { design_id: '000000000002', qty: 1, slot: 1 }];
  const store = {
    manifest: () => ({ mode: 'pallets', site, cargo: rows }), designSummary: () => summary,
    ship: () => ({ id: 'ship', number: 1, site }),
  };
  const game = makeGame(store, {}, () => '');
  const original = await game.manifest(player);
  site = 'korolev';
  const cached = await game.manifest(player);
  assert.equal(cached.ship.site, 'korolev');
  assert.equal(cached.placements[0], original.placements[0]);
  rows[1].qty = 2;
  const changed = await game.manifest(player);
  assert.equal(changed.placements.length, 3);
  assert.equal(changed.placements[0], cached.placements[0]);
  assert.notEqual(changed.placements[1], cached.placements[1]);
});

test('an oversized saved load can be read, reduced and brought back within the cap', async (t) => {
  const f = await fixture(t);
  const { player, token } = await f.signup('Saved cargo');
  const { id } = await f.json('/api/designs', {
    method: 'POST', token, body: { design: box('Tiny saved cargo', [0.002, 0.002, 0.002], 'fabric') },
  });
  const db = new DatabaseSync(path.join(f.dir, 'data', 'adf.db'));
  const ship = db.prepare('SELECT id FROM ships WHERE account_id = ? AND number = 1').get(player.id).id;
  db.prepare('INSERT INTO ship_cargo (ship_id, design_id, slot, qty) VALUES (?, ?, -1, 1001)').run(ship, id);
  db.close();
  const invalid = await f.json('/api/manifest', { token });
  assert.equal(invalid.fits, false);
  assert.deepEqual(invalid.placements, []);
  assert.deepEqual(invalid.failures, [{ design_id: id, qty: 1001, reason: 'piece_limit' }]);
  const set = (qty) => f.json('/api/manifest/items', { method: 'POST', token, body: { design_id: id, qty } });
  assert.equal((await set(1000)).fits, false);
  assert.equal((await set(STARSHIP.max_pieces)).placements.length, STARSHIP.max_pieces);
});

test('invalid saved stowed geometry can be unloaded', async () => {
  const player = { id: 'player' };
  const invalid = JSON.stringify({ name: 'Old fold', parts: [
    { type: 'box', material: 'steel', size: [1, 1, 1] },
    { type: 'box', material: 'steel', size: [1, 1, 1], pos: [2, 0, 0], stowed: { pos: [0, 0, 0] } },
  ] });
  const id = '000000000001';
  let cargo = [{ design_id: id, slot: -1, qty: 1 }];
  let summary;
  const store = {
    manifest: () => ({ mode: 'bay', site: 'jezero', cargo }),
    ship: () => ({ id: 'ship', number: 1, site: 'jezero' }),
    loadable: () => true,
    suspended: () => false,
    designSummary: () => summary,
    refreshDesignStats() {
      assert.equal(computeDesign(JSON.parse(invalid)).ok, false);
      summary = JSON.stringify({ name: 'Old fold', mass_kg: null, cost_J: null, size: null });
    },
    manifestIsOpen: () => true,
    transaction: (fn) => fn(),
    setCargo: () => { cargo = []; },
    bumpManifest: () => 1,
    pruneDesigns() {},
  };
  const game = makeGame(store, { emit() {} }, () => '');
  const manifest = await game.manifest(player);
  assert.deepEqual(manifest.failures, [{ design_id: id, qty: 1, reason: 'invalid_design' }]);
  assert.deepEqual((await game.setCargo(player, id, { qty: 0 })).items, []);
});

test('manifest uses the design hull and reports tilt for Season 0 cargo', async (t) => {
  const f = await fixture(t);
  const { token } = await f.signup('Season Cargo');
  const designs = (await f.json('/api/designs?limit=100')).designs;
  const set = (id, qty, status = 200) => f.json('/api/manifest/items', {
    method: 'POST', token, body: { design_id: id, qty },
  }, status);
  for (const file of ['habitat', 'greenhouse', 'regolith-plant', 'propellant-plant', 'tank-methane', 'solar-array']) {
    const design = JSON.parse(await readFile(path.join(root, 'content', 'season0', `${file}.json`), 'utf8'));
    const { id } = designs.find(({ name }) => name === design.name);
    if (file === 'solar-array') {
      assert.equal((await set(id, 1, 409)).error, 'footprint');
      continue;
    }
    const manifest = await set(id, 1);
    assert.equal(manifest.fits, true);
    assert.deepEqual(Object.keys(manifest.items[0]).sort(), ['cost_J', 'design_id', 'mass_kg', 'name', 'qty', 'size']);
    assert.equal(manifest.placements[0].tilt, 'z');
    assert.deepEqual(await f.json('/api/manifest', { token }), manifest);
    await set(id, 0);
  }
});

test('Season 0 reimports changed files and keeps the last valid site layout', async (t) => {
  const f = await fixture(t, { manual: true });
  const testRoot = path.join(f.dir, 'root');
  const seed = path.join(testRoot, 'content/season0');
  await mkdir(seed, { recursive: true });
  await mkdir(path.join(testRoot, 'docs'));
  await copyFile(path.join(root, 'docs/DESIGN_FORMAT.md'), path.join(testRoot, 'docs/DESIGN_FORMAT.md'));
  await copyFile(path.join(root, 'docs/WORLD.md'), path.join(testRoot, 'docs/WORLD.md'));
  const write = (file, data) => writeFile(path.join(seed, file), JSON.stringify(data));
  const design = box('Habitat');
  await write('habitat.json', design);
  await writeFile(path.join(seed, 'broken.json'), '{');
  const placements = [{ file: 'habitat.json', pos: [1, 2], rot_y: 90, name: 'Hab', key: 'hab' }];
  const cable = {
    id: 'power', type: 'cable', width_m: 0.04,
    points: [{ placement: 'hab' }, [4, 6], [7, 10]],
    conductor: { material: 'copper', area_mm2: 100 },
  };
  const road = { id: 'haul', type: 'road', width_m: 4, points: [[0, 0], [3, 4]] };
  await write('site-jezero.json', { placements, links: [cable, road] });
  await f.start({ root: testRoot });
  const initial = await f.json('/api/sites/jezero/placements');
  const first = initial.placements[0];
  assert.equal(first.design, undefined, 'a design is listed once, under designs');
  assert.deepEqual(initial.designs, { [first.design_id]: design });
  // Built once: the same ETag every time, a 304 for a reader who has it, gzip made in advance.
  const plain = await fetch(f.url() + '/api/sites/jezero/placements', { headers: { 'Accept-Encoding': 'identity' } });
  const etag = plain.headers.get('etag');
  assert.ok(etag && plain.headers.get('content-encoding') === null);
  const zipped = await fetch(f.url() + '/api/sites/jezero/placements', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(zipped.headers.get('content-encoding'), 'gzip');
  assert.equal(zipped.headers.get('etag'), etag);
  assert.deepEqual(await zipped.json(), initial);
  const again = await fetch(f.url() + '/api/sites/jezero/placements', { headers: { 'If-None-Match': etag } });
  assert.equal(again.status, 304);
  assert.deepEqual(first.pos, [1, 2]);
  assert.equal(first.rot_y, 90);
  assert.equal(first.owner.name, 'FOUNDER');
  assert.deepEqual(initial.links[0], {
    ...cable, points: [[1, 2], [4, 6], [7, 10]], from_placement_id: first.id, length_m: 10,
    mass_kg: 8.96, cost_J: 645120000,
  });
  assert.deepEqual(initial.links[1], { ...road, length_m: 5 });
  assert.deepEqual(await f.json('/api/sites/korolev/placements'), { placements: [], designs: {}, links: [] });
  assert.equal((await f.json('/api/designs?published=1')).designs.length, 1);
  assert.deepEqual(await f.json('/content/season0/habitat.json'), design);
  await f.close();

  const invalidLinks = [
    { ...road, points: Array.from({ length: 1001 }, (_, i) => [i, 0]) },
    { ...road, width_m: 101 },
    { ...road, width_m: NaN },
    { ...road, width_m: -1 },
    { ...cable, width_m: 0.01 },
    { ...cable, width_m: 1.01 },
    ...[100001, NaN, -1].map((area_mm2) => ({ ...cable, conductor: { ...cable.conductor, area_mm2 } })),
  ];
  for (const link of invalidLinks) {
    await write('site-jezero.json', { placements, links: [link] });
    await f.start({ root: testRoot });
    assert.deepEqual(await f.json('/api/sites/jezero/placements'), initial);
    await f.close();
  }

  const changed = box('Habitat', [1.5, 1, 1]);
  await write('habitat.json', changed);
  await write('site-jezero.json', { placements, links: [{ ...cable, points: [[1, 2], { placement: 'missing' }] }] });
  await f.start({ root: testRoot });
  assert.deepEqual(await f.json('/api/sites/jezero/placements'), initial);
  assert.notEqual((await f.json('/api/designs?published=1')).designs[0].id, first.design_id);
  await f.close();

  await write('site-jezero.json', { placements: [{ file: 'habitat.json', pos: [3, 4], key: 'hab' }] });
  await f.start({ root: testRoot });
  const updated = await f.json('/api/sites/jezero/placements');
  const final = updated.placements[0];
  assert.deepEqual(updated.links, []);
  assert.deepEqual(updated.designs[final.design_id], changed);
  assert.deepEqual(final.pos, [3, 4]);
  assert.deepEqual(final.owner, first.owner);
  assert.equal(final.id, first.id);
  assert.equal((await f.json('/api/designs?published=1')).designs.length, 1);
});

test('malformed data, excess requests, preview parameters and a launched ship lock', async (t) => {
  const f = await fixture(t, { windowDays: 0 });
  const { token } = await f.signup('Limits');
  const saved = await f.json('/api/designs', { method: 'POST', token, body: { design: box('Closed') } });
  await f.json('/api/manifest/items', { method: 'POST', token, body: { design_id: saved.id, qty: 1 } });
  await f.json('/api/ships/launch', { method: 'POST', token });
  const locked = await f.json('/api/manifest/items', { method: 'POST', token, body: { design_id: saved.id, qty: 2 } }, 409);
  assert.equal(locked.error, 'ship_in_transit');
  await f.json('/api/designs/..%2fadf-test-missing.json/preview.png', {}, 400);
  await f.json(`/api/designs/${saved.id}/preview.png?view=../secret`, {}, 400);
  await f.json(`/api/designs/${saved.id}/preview.png?w=99999`, {}, 400);
  const endpoint = '/api/designs/validate';
  const malformed = await fetch(f.url() + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: 'Invalid request' });
  assert.equal((await f.request(endpoint, { method: 'POST', body: { padding: 'x'.repeat(2 * 1024 * 1024) } })).status, 413);
  const validate = (design) => f.json(endpoint, { method: 'POST', body: { design } });
  assert.equal((await validate({ ...box('Huge array'), parts: [{
    ...box('Huge array').parts[0], array: { count: [600, 600, 600], step: [1, 1, 1] }, mirror: 'xyz',
  }] })).ok, false);
  assert.equal((await validate(box('Fake material', [1, 1, 1], '__proto__'))).ok, false);
  const validArray = box('Long array');
  validArray.parts[0].array = { count: [80, 1, 1], step: [1, 1, 1] };
  assert.equal((await validate(validArray)).parts_count, 80);
  // Use a fresh, fixed rate-limit window for this burst of cheap requests.
  const nextMinute = (Math.floor(Date.now() / 60000) + 1) * 60000;
  t.mock.method(Date, 'now', () => nextMinute);
  await Promise.all(Array.from({ length: 30 }, (_, i) => f.json('/api/auth/signup', {
    method: 'POST', body: { name: `Player ${i}`, password: 'short' },
  }, 400)));
  await f.json('/api/auth/signup', { method: 'POST', body: { name: 'Player 30', password: 'long enough pw' } }, 429);
  await f.json('/api/world');
});
