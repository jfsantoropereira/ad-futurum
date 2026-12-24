import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixture.js';

// Fixes whose handler and whose route were written by different workers: checked end to end here.
test('site_energy and machine_energy take owner "me" over HTTP and MCP, and refuse it unsigned', { timeout: 60000 }, async (t) => {
  delete process.env.ADF_WORLD;
  t.after(() => { process.env.ADF_WORLD = 'off'; });
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  const f = await fixture(t, { env: { ADF_WORLD: 'open' }, worldProviders: new Map([['jezero', flat], ['korolev', flat]]) });
  const me = await f.signup('Reader Me');
  const mine = await f.json('/api/sites/jezero/energy?owner=me', { token: me.token });
  assert.ok(Array.isArray(mine.sols), JSON.stringify(mine).slice(0, 200));
  const unsigned = await f.request('/api/sites/jezero/energy?owner=me');
  assert.equal(unsigned.status, 401);
  assert.equal((await unsigned.json()).field, 'owner');

  const key = (await f.json('/api/auth/keys', { method: 'POST', body: {}, token: me.token }, 201)).secret;
  const call = async (name, args, token) => (await (await f.request('/mcp', { method: 'POST', token,
    headers: { Accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).json()).result;
  const viaMcp = await call('site_energy', { site: 'jezero', owner: 'me' }, key);
  assert.ok(!viaMcp.isError, viaMcp.content[0].text);
  assert.deepEqual(JSON.parse(viaMcp.content[0].text).sols, mine.sols);
  const anonymous = await call('site_energy', { site: 'jezero', owner: 'me' });
  assert.equal(anonymous.structuredContent.error, 'auth_required');
});

test('a stale token on a public economy read gets the public answer; "me" still needs a real sign-in', { timeout: 60000 }, async (t) => {
  delete process.env.ADF_WORLD;
  t.after(() => { process.env.ADF_WORLD = 'off'; });
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  const f = await fixture(t, { env: { ADF_WORLD: 'open' }, worldProviders: new Map([['jezero', flat], ['korolev', flat]]) });
  const stale = 'adfs_' + 'x'.repeat(43);
  for (const route of ['/api/sites/jezero/balances', '/api/sites/jezero/ledger', '/api/sites/jezero/energy', '/api/sites/jezero/gifts']) {
    assert.equal((await f.request(route, { token: stale })).status, 200, route);
  }
  for (const route of ['/api/balances/me', '/api/sites/jezero/energy?owner=me']) {
    assert.equal((await f.request(route, { token: stale })).status, 401, route);
  }
});

test('a load refusal reaches an MCP agent with its reason and numbers; design_save says when a design cannot ship', { timeout: 120000 }, async (t) => {
  const f = await fixture(t);
  const me = await f.signup('Loader Me');
  const key = (await f.json('/api/auth/keys', { method: 'POST', body: {}, token: me.token }, 201)).secret;
  const call = async (name, args) => (await (await f.request('/mcp', { method: 'POST', token: key,
    headers: { Accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).json()).result;
  const list = JSON.parse((await call('design_list', { published: true, limit: 100 })).content[0].text);
  const reactor = list.designs.find((row) => row.name === 'Reactor unit');
  assert.ok(reactor, 'the stock reactor is listed');
  assert.equal(reactor.can_ship, false);
  const refused = await call('manifest_add', { design_id: reactor.id });
  assert.ok(refused.isError);
  assert.equal(refused.structuredContent.error, 'plot_full');
  assert.match(refused.structuredContent.reason, /can never ship/);
  assert.equal(refused.structuredContent.detail.max_keep_out_m, 59);
  assert.match(refused.content[0].text, /^plot_full: design_id: .*can never ship/);
  // A design wider than the bay: the save's own text says it cannot ship.
  const slab = { format: 'adf/0', name: 'Wide slab', kind: 'structure', parts: [{ type: 'box', material: 'aluminum', size: [9, 0.2, 9] }] };
  const saved = await call('design_save', { design: slab });
  assert.ok(!saved.isError, saved.content[0].text);
  assert.equal(saved.structuredContent.can_ship, false);
  assert.match(saved.content[0].text, /^Cannot ship: /m);
});

test('site_things and site_changes give an agent compact rows unless it asks for full ones; a world refusal over HTTP says what it concerns', { timeout: 120000 }, async (t) => {
  const { sampleAdf0 } = await import('./fixture.js');
  process.env.ADF_WORLD = 'open';
  process.env.ADF_DEV_PLACE = '1';
  t.after(() => { process.env.ADF_WORLD = 'off'; delete process.env.ADF_DEV_PLACE; });
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  const f = await fixture(t, { worldProviders: new Map([['jezero', flat], ['korolev', flat]]) });
  const me = await f.signup('Rows Me');
  const key = (await f.json('/api/auth/keys', { method: 'POST', body: {}, token: me.token }, 201)).secret;
  const call = async (name, args) => (await (await f.request('/mcp', { method: 'POST', token: key,
    headers: { Accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).json()).result;
  // Seed a moving rover on a test plot so both site_things and site_changes carry non-empty plans.
  const design = await f.json('/api/designs', { method: 'POST', token: me.token, body: { design: { ...sampleAdf0, kind: 'machine' } } });
  const placed = await f.json('/api/sites/jezero/test-placement', { method: 'POST', token: me.token,
    body: { design_id: design.id, pos: [3000, 3000], plot: { pos: [3000, 3000] } } }, 201);
  const roverId = placed.thing.id;
  const where = { site: 'jezero', pos: [3000, 3000], radius_m: 128 };
  const before = JSON.parse((await call('site_things', where)).content[0].text);
  await f.json(`/api/machines/${roverId}/command`, { method: 'POST', token: me.token, body: { kind: 'go_to', pos: [3020, 3000] } });
  let fullData;
  for (let i = 0; i < 40; i++) {
    const res = await call('site_things', { ...where, rows: 'full' });
    assert.ok(!res.isError, res.content[0].text.slice(0, 200));
    fullData = JSON.parse(res.content[0].text);
    const row = fullData.things.find(({ thing }) => thing.id === roverId);
    if (row?.thing.plan?.length > 0 && row.thing.current?.kind === 'drive') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const compactRes = await call('site_things', where);
  assert.ok(!compactRes.isError, compactRes.content[0].text.slice(0, 200));
  const compactData = JSON.parse(compactRes.content[0].text);
  // The reply says which rows it gives: compact unless full is asked for.
  assert.equal(compactData.rows, 'compact');
  assert.notEqual(fullData.rows, 'compact');
  assert.ok(fullData.things.length > 0, 'fixture query returned the seeded rover');
  assert.deepEqual(compactData.things.map(({ thing }) => thing.id), fullData.things.map(({ thing }) => thing.id));
  const fullRow = fullData.things.find(({ thing }) => thing.id === roverId);
  const compactRow = compactData.things.find(({ thing }) => thing.id === roverId);
  assert.ok(fullRow?.thing.plan?.length > 0, 'full site_things row carries packed plan');
  assert.equal(fullRow.thing.current?.kind, 'drive');
  assert.ok(fullRow.thing.state, 'full site_things row carries thing.state');
  assert.ok(!('plan' in compactRow.thing) && !('current' in compactRow.thing) && !('next' in compactRow.thing) && !('state' in compactRow.thing),
    'compact site_things row omits plan, current, next, and thing.state');
  assert.ok(compactRow.state && compactRow.thing.id === roverId && compactRow.thing.status === 'running',
    'compact site_things row keeps id, status, and side-by-side state');
  const wrongThings = await call('site_things', { ...where, rows: 'everything' });
  assert.equal(wrongThings.structuredContent.field, 'rows');
  // site_changes: compact by default omits plans; full includes them.
  const compactChangesRes = await call('site_changes', { ...where, since: before.seq });
  const fullChangesRes = await call('site_changes', { ...where, since: before.seq, rows: 'full' });
  assert.ok(!compactChangesRes.isError && !fullChangesRes.isError, compactChangesRes.content[0].text.slice(0, 200));
  const compactChanges = JSON.parse(compactChangesRes.content[0].text);
  const fullChanges = JSON.parse(fullChangesRes.content[0].text);
  assert.equal(compactChanges.rows, 'compact');
  assert.notEqual(fullChanges.rows, 'compact');
  const fullMoved = fullChanges.events.flatMap((e) => e.things ?? []).find((row) => row.id === roverId && row.plan?.length > 0);
  assert.ok(fullMoved, 'full site_changes carries the rover event with a packed plan');
  const compactEventThings = compactChanges.events.flatMap((e) => e.things ?? []).filter((row) => row.id === roverId);
  assert.ok(compactEventThings.length > 0, 'compact site_changes includes rover events');
  assert.ok(compactEventThings.every((row) => !('plan' in row) && row.state && row.id === roverId),
    'compact site_changes omits plan while keeping id and state');
  const wrongChanges = await call('site_changes', { ...where, since: before.seq, rows: 'everything' });
  assert.equal(wrongChanges.structuredContent.field, 'rows');
  // The browser's route is unchanged: full rows.
  const http = await f.json('/api/sites/jezero/things?x=3000&z=3000&radius_m=128');
  const httpRow = http.things.find(({ thing }) => thing.id === roverId);
  assert.ok(httpRow?.thing.plan?.length > 0 && httpRow.thing.current?.kind === 'drive', 'HTTP returns full rows');
  const refused = await f.request('/api/sites/jezero/things?x=0&z=0&radius_m=9999');
  assert.equal(refused.status, 400);
  assert.equal((await refused.json()).field, 'radius_m');
});

test('can_ship agrees with manifest_add for a piece that only a pallet takes within the packing work limit', { timeout: 120000 }, async (t) => {
  const f = await fixture(t);
  const me = await f.signup('Kite Me');
  // 600 parts in a flat kite 7.6 m across and 2.6 m thick. Standing, it fits no bay and each try costs
  // 600 parts of the bay's work limit, which is spent before the flat way is tried. A pallet skips the
  // standing ways for their height and takes it flat.
  const s = 0.002, tiny = (pos) => ({ type: 'box', material: 'fabric', size: [s, s, s], pos });
  const corners = [];
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) corners.push([sx * 3.8, 3.8, sz * 1.3]);
  for (const y of [0.001, 7.6]) for (const sz of [-1, 1]) corners.push([0, y, sz * 1.3]);
  corners.push([-3.8, 3.8 + 1.35, 0]);
  const design = { format: 'adf/0', name: 'Kite', kind: 'structure', parts: [...corners.map(tiny),
    { type: 'box', material: 'fabric', size: [s, s, s], pos: [0, 3.8, 0], array: { count: [600 - corners.length, 1, 1], step: [0.003, 0, 0] } }] };
  const saved = await f.json('/api/designs', { method: 'POST', token: me.token, body: { design } });
  assert.equal(saved.can_ship, true, JSON.stringify(saved.cannot_ship));
  await f.json('/api/manifest', { method: 'PATCH', token: me.token, body: { mode: 'pallets' } });
  const added = await f.request('/api/manifest/items', { method: 'POST', token: me.token, body: { design_id: saved.id, add: 1 } });
  assert.equal(added.status, 200);
});

test('balance_get lists the caller\'s own banks, and nobody else\'s', { timeout: 60000 }, async (t) => {
  const { makeEconReads } = await import('../econ/reads.js');
  const { openStore } = await import('../storage.js');
  const { temp } = await import('./world-fixture.js');
  const store = openStore(await temp(t, 'adf-play-lead-banks-'), 7);
  t.after(() => store.close());
  const ada = store.createPlayer('Ada', 'k-ada'), bo = store.createPlayer('Bo', 'k-bo');
  const world = { enabled: true, mode: 'open', time: () => 1800000000000, energyNow: () => [],
    bankEnergy: (site) => new Map(site === 'jezero' ? [[ada.id, 10.9]] : []),
    // What the world gives (server/world.js banks): exact figures, shown here in whole joules.
    banks: (site, owner) => site === 'jezero' && owner === ada.id ? [{ id: 'bank-1', name: 'Vault', pos: [1, 2], stored_J: 10.9, capacity_J: 100.2 }] : [] };
  const reads = makeEconReads({ econ: store.econ, stage: world, market: { view: (r) => r, viewHolding: (id) => ({ id }), viewSocket: (r) => r } });
  const mine = reads.balance('me', ada).balances.find(({ site }) => site === 'jezero');
  assert.deepEqual(mine.banks, [{ id: 'bank-1', name: 'Vault', pos: [1, 2], stored_J: 10, capacity_J: 100 }]);
  // Someone else's balance is public, their list of banks is not repeated here.
  assert.equal(reads.balance(ada.id, bo).balances[0].banks, undefined);
  assert.equal(reads.balance(ada.id).balances[0].banks, undefined);
  // With no owner given a signed-in caller gets their own; unsigned, the argument is named.
  assert.deepEqual(reads.balance(undefined, ada), reads.balance('me', ada));
  assert.throws(() => reads.balance(undefined), (error) => error.message === 'bad_input' && error.field === 'owner');
});

test('a load change answers compactly over MCP', { timeout: 120000 }, async (t) => {
  delete process.env.ADF_WORLD;
  t.after(() => { process.env.ADF_WORLD = 'off'; });
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  const f = await fixture(t, { env: { ADF_WORLD: 'open' }, worldProviders: new Map([['jezero', flat], ['korolev', flat]]) });
  const me = await f.signup('Compact Me');
  const key = (await f.json('/api/auth/keys', { method: 'POST', body: {}, token: me.token }, 201)).secret;
  const call = async (name, args) => (await (await f.request('/mcp', { method: 'POST', token: key,
    headers: { Accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).json()).result;
  const list = JSON.parse((await call('design_list', { published: true, limit: 100 })).content[0].text);
  const piece = list.designs.filter((row) => row.can_ship).sort((a, b) => a.mass_kg - b.mass_kg)[0];
  const added = JSON.parse((await call('manifest_add', { design_id: piece.id, count: 2 })).content[0].text);
  assert.equal(added.placements, undefined, 'where each piece sits is left to manifest_get');
  assert.equal(added.placements_count, 2);
  assert.deepEqual(Object.keys(added.ship).sort(), ['number', 'site']);
  assert.ok(added.items.length === 1 && added.plot, 'what is aboard and the room left are still told');
  const full = JSON.parse((await call('manifest_get', {})).content[0].text);
  assert.equal(full.placements.length, 2);
  assert.equal(full.ship.payload_kg, 100000);
  // The browser's route answers as before.
  const http = await f.json('/api/manifest', { token: me.token });
  assert.equal(http.placements.length, 2);
});

test('market_list without a book, or with one that does not exist, names the argument and the books there are', async (t) => {
  const { makeEconReads } = await import('../econ/reads.js');
  const { openStore } = await import('../storage.js');
  const { temp } = await import('./world-fixture.js');
  const store = openStore(await temp(t, 'adf-play-lead-book-'), 7);
  t.after(() => store.close());
  const world = { enabled: true, mode: 'open', time: () => 1800000000000, energyNow: () => [], bankEnergy: () => new Map() };
  const reads = makeEconReads({ econ: store.econ, stage: world, market: { view: (r) => r, viewHolding: (id) => ({ id }), viewSocket: (r) => r } });
  for (const book of [undefined, 'bank']) {
    assert.throws(() => reads.market('jezero', book), (error) => error.status === 400 && error.message === 'bad_input' &&
      error.field === 'book' && /holdings/.test(error.reason));
  }
  assert.deepEqual(reads.market('jezero', 'offers').offers, []);
});

test('site_books lists redemptions that closed without filling, apart from stopped links', async (t) => {
  const { readBooks } = await import('../econ/books.js');
  const { openStore } = await import('../storage.js');
  const { temp } = await import('./world-fixture.js');
  const store = openStore(await temp(t, 'adf-play-lead-closed-'), 7);
  t.after(() => store.close());
  const world = { enabled: true, mode: 'open', time: () => 1800000000000, energyNow: () => [], bankEnergy: () => new Map() };
  const books = readBooks(store.econ, world, 'jezero');
  assert.deepEqual(books.grid_links_closed, []);
  assert.deepEqual(books.grid_links_stopped, []);
});
