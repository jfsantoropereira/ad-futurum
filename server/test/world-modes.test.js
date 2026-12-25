import { FOUNDER_STREAM } from '../world-stream.js';
// ADF_WORLD: off, founder (the default) and open, over HTTP and MCP.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import test from 'node:test';
import { loadElevation } from '../elevation.js';
import { MCP_WRITES } from '../mcp.js';
import { guideFor, toolsFor, worldMode } from '../world-mode.js';
import { fixture, root, sample } from './fixture.js';
import { designFile } from './world-fixture.js';
import { copyFile, cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const crate = { format: 'adf/0', name: 'Crate', kind: 'structure', parts: [{ type: 'box', size: [1, 1, 1], material: 'aluminum' }] };
const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
const providers = () => new Map([['jezero', flat], ['korolev', flat]]);
const ADMIN = 'k'.repeat(40);
const ORDERS = ['machines_list', 'parcel_open', 'machine_command', 'program_set', 'program_stop'];
const READS = ['site_snapshot', 'site_changes', 'machine_get', 'terrain_scan', 'site_minerals', 'site_things', 'land_get'];

async function mcp(url, token) {
  const client = new Client({ name: 'modes-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), token && { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
  const tools = (await client.listTools()).tools;
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { text: result.content[0].text, error: Boolean(result.isError) };
  };
  return { client, tools, names: tools.map((tool) => tool.name), call };
}

test('ADF_WORLD names a mode; unset is founder; anything unknown is off and is reported once', () => {
  assert.equal(worldMode({}), 'founder');
  assert.equal(worldMode({ ADF_WORLD: '' }), 'founder');
  for (const mode of ['off', 'founder', 'open']) assert.equal(worldMode({ ADF_WORLD: mode }), mode);
  const logged = [], error = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    for (let i = 0; i < 3; i++) assert.equal(worldMode({ ADF_WORLD: 'opne' }), 'off', 'a typing mistake cannot switch player control on');
    assert.equal(worldMode({ ADF_WORLD: 'ON' }), 'off');
  } finally { console.error = error; }
  assert.equal(logged.length, 2, 'each unknown value is reported once: ' + logged);
  assert.ok(logged[0].includes('opne'));
  assert.deepEqual(toolsFor('off'), []);
  assert.deepEqual(toolsFor('founder'), READS);
  assert.deepEqual(toolsFor('open').filter((name) => !READS.includes(name)), ORDERS);
});

test('the guide tells each mode only what that mode offers', async () => {
  const text = await readFile(new URL('../../docs/WORLD.md', import.meta.url), 'utf8');
  const founder = guideFor('founder', text), open = guideFor('open', text);
  assert.equal(guideFor('off', text), '');
  assert.ok(!founder.includes('<!-- mode') && !open.includes('<!-- mode') && !founder.includes('<!-- /mode'), 'the markers themselves are not shown');
  // Nothing a founder-mode server refuses is advertised to its readers.
  for (const name of [...ORDERS, '/command', '/program`', '/claims', 'test-placement', 'ADF_DEV_PLACE']) {
    assert.ok(!founder.includes(name), 'the founder guide does not mention ' + name);
  }
  for (const name of [...ORDERS, ...READS]) assert.ok(open.includes(name), 'the open guide documents ' + name);
  for (const name of READS) assert.ok(founder.includes(name), 'the founder guide documents ' + name);
  assert.ok(founder.includes('founder_only'));
  // Both describe what a reader sees in rows and on the ground.
  for (const part of ['## Ground', '## Rows and events', 'plan_seq', '`paved`', '`grade`', '`sinter`']) {
    assert.ok(founder.includes(part) && open.includes(part), 'both guides have ' + part);
  }
  // The lead's part (routes, streams, storage, files) is shown to no agent.
  for (const part of ['## Terrain provider', '/api/', 'Last-Event-ID', 'SQLite', 'shared/', 'ADF_WORLD']) {
    assert.ok(text.includes(part) && !founder.includes(part) && !open.includes(part), 'no guide shows ' + part);
  }
});

test('ADF_WORLD=off: no engine, no terrain grids read, and everything else works', async (t) => {
  process.env.ADF_WORLD = 'off';
  t.after(() => { delete process.env.ADF_WORLD; });
  // The start-up does not even look for the grids.
  assert.equal((await loadElevation('/nonexistent', '/nonexistent/also')).size, 0);
  const server = await fixture(t, { elevationDir: '/nonexistent/grids', env: { ...process.env, ADF_ADMIN_KEY: ADMIN } });
  const { token } = await server.signup('OFFMODE');
  assert.equal((await server.json('/api/world')).season, 1);
  assert.ok(Array.isArray((await server.json('/api/sites/jezero/placements')).placements));
  assert.equal((await server.json('/api/me', { token })).player.name, 'OFFMODE');
  assert.equal(typeof (await server.json('/api/designs', { method: 'POST', token, body: { design: crate } })).id, 'string');
  for (const route of ['/api/sites/jezero/snapshot', '/api/sites/jezero/events?x=0&z=0', '/api/sites/jezero/changes', '/api/sites/jezero/scan?x=0&z=0',
    '/api/sites/jezero/tiles?x=0&z=0', '/api/sites/jezero/things?x=0&z=0', '/api/sites/jezero/land', '/api/sites/jezero/landed', '/api/machines', '/api/machines/abc', '/api/land',
    '/api/admin/world/machines', '/api/admin/world/status']) {
    assert.deepEqual(await server.json(route, { token }, 404), { error: 'world_off' }, route);
  }
  assert.deepEqual(await server.json('/api/admin/world/machines/x/program', { method: 'PUT', headers: { Authorization: 'Bearer ' + ADMIN }, body: { steps: [] } }, 404), { error: 'world_off' });
  for (const [route, body] of [['/api/machines/abc/command', { kind: 'go_to', pos: [0, 0] }], ['/api/sites/jezero/claims', {}]]) {
    assert.deepEqual(await server.json(route, { method: 'POST', token, body }, 404), { error: 'world_off' }, route);
  }
  const { client, names, call } = await mcp(server.url(), token);
  t.after(() => client.close());
  for (const name of [...READS, ...ORDERS]) assert.ok(!names.includes(name), name + ' is not offered');
  assert.ok(!(await call('guide', { topic: 'all' })).text.includes('# Mars world'), 'the guide leaves the engine out');
  assert.ok(!client.getInstructions().includes('machine') || !/machine_|site_snapshot|terrain_scan/.test(client.getInstructions()));
});

test('founder mode: everyone may watch, nobody but FOUNDER gives an order, and no request from a player changes the world', { timeout: 60000 }, async (t) => {
  // The default: ADF_WORLD is not set.
  delete process.env.ADF_WORLD;
  const server = await fixture(t, { manual: true, worldProviders: providers(), env: { ...process.env, ADF_ADMIN_KEY: ADMIN } });
  // The shipped maps have no exhibit. This server's Jezero has one FOUNDER machine with a program.
  const testRoot = path.join(server.dir, 'root'), start = [3000, 3000];
  for (const folder of ['content', 'docs']) await cp(path.join(root, folder), path.join(testRoot, folder), { recursive: true });
  const seeds = path.join(testRoot, 'content/season0');
  await copyFile(designFile('hauler.json'), path.join(seeds, 'hauler.json'));
  const map = JSON.parse(await readFile(path.join(seeds, 'site-jezero.json'), 'utf8'));
  map.machines.push({ key: 'hauler-1', file: 'hauler.json', pos: start, name: 'Hauler 1', program: [{ kind: 'wait', seconds: 60 }] });
  await writeFile(path.join(seeds, 'site-jezero.json'), JSON.stringify(map));
  await server.start({ root: testRoot });
  const admin = { Authorization: 'Bearer ' + ADMIN };
  const status = () => server.json('/api/admin/world/status', { headers: admin });
  const { token } = await server.signup('WATCHER');
  // Wait for all layout machines before stopping their programs.
  for (const site of ['jezero', 'korolev']) {
    const layout = JSON.parse(await readFile(path.join(seeds, `site-${site}.json`), 'utf8'));
    const machines = async () => {
      const found = [];
      for (let after = '', page; after !== null; after = page.after) {
        page = await server.json(`/api/admin/world/machines?site=${site}&after=${after}`, { headers: admin });
        found.push(...page.machines);
      }
      return found;
    };
    let found, until = Date.now() + 10000;
    do {
      found = await machines();
      if (found.length === layout.machines.length) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < until);
    assert.equal(found.length, layout.machines.length, site);
    for (const { thing } of found) {
      assert.equal((await server.request(`/api/admin/world/machines/${thing.id}/program`, { method: 'DELETE', headers: admin })).status, 200);
    }
  }
  // Then note where the world stands.
  const before = await status();
  assert.equal(before.mode, 'founder');

  // Reads, with no account at all.
  // (Round the machine: there is nothing at the site's origin.)
  const snapshot = await server.json(`/api/sites/jezero/snapshot?x=${start[0]}&z=${start[1]}&radius_m=128`);
  assert.ok(snapshot.epoch && snapshot.terrain.bounds && Array.isArray(snapshot.things) && snapshot.ground);
  assert.ok(snapshot.things.length > 0 && snapshot.things.every((row) => row.owner.name === 'FOUNDER'), 'the base is FOUNDER’s');
  const thing = snapshot.things[0];
  assert.equal((await server.json('/api/machines/' + thing.id)).thing.id, thing.id);
  assert.equal((await server.json('/api/sites/jezero/scan?x=0&z=0&count=5&spacing_m=1')).cells.length, 25);
  assert.ok(Array.isArray((await server.json('/api/sites/jezero/things?x=0&z=0&radius_m=64')).things));
  assert.ok(Array.isArray((await server.json('/api/sites/jezero/tiles?x=0&z=0&size=2')).tiles));
  assert.equal((await server.json('/api/sites/jezero/changes?since=0')).reset, false);
  assert.ok(Array.isArray((await server.json('/api/sites/jezero/land?x=0&z=0&radius_m=500')).parcels));
  // A stream needs a region, of a size a camera can see.
  assert.deepEqual(await server.json('/api/sites/jezero/events?since=0', {}, 400), { error: 'region_required' });
  assert.deepEqual(await server.json('/api/sites/jezero/events?since=0&x=0&z=0&radius_m=2000', {}, 400),
    { error: 'bad_input', field: 'radius_m', reason: 'expected a number from 1 to 1024 m', detail: { min: 1, max: 1024 } });
  const stream = await fetch(server.url() + '/api/sites/jezero/events?since=' + snapshot.seq + '&epoch=' + snapshot.epoch + '&x=0&z=0&radius_m=256', { signal: AbortSignal.timeout(4000) });
  assert.equal(stream.status, 200);
  assert.ok(new TextDecoder().decode((await stream.body.getReader().read()).value).includes('event: clock'));
  // `fresh` is for an owner who has just given an order. Nobody here has: it is the shared page.
  assert.equal((await server.request('/api/sites/jezero/snapshot?fresh=1')).headers.get('cache-control'), 'public, max-age=1');

  // Every way of giving an order answers founder_only: signed in or not, body or none.
  const orders = [['POST', `/api/machines/${thing.id}/command`, { kind: 'go_to', pos: [5, 5] }], ['PUT', `/api/machines/${thing.id}/program`, { steps: [{ kind: 'go_to', pos: [5, 5] }] }],
    ['DELETE', `/api/machines/${thing.id}/program`], ['POST', '/api/sites/jezero/claims', { from: [3000, 3000], to: [3050, 3050] }], ['DELETE', '/api/claims/claim-1'],
    ['PUT', '/api/parcels/plot-1', { open: true }], ['POST', '/api/sites/jezero/test-placement', { plot: { pos: [3000, 3000] } }], ['GET', '/api/machines'], ['GET', '/api/land'],
    ['POST', `/api/machines/${thing.id}/command`, 'not json at all']];
  for (const who of [token, undefined]) for (const [method, route, body] of orders) {
    const response = typeof body === 'string'
      ? await fetch(server.url() + route, { method, body, headers: { 'Content-Type': 'application/json', ...(who && { Authorization: 'Bearer ' + who }) } })
      : await server.request(route, { method, token: who, body });
    assert.equal(response.status, 403, method + ' ' + route);
    assert.deepEqual(await response.json(), { error: 'founder_only' }, method + ' ' + route);
  }

  // MCP: the reading tools, and nothing that gives an order. The instructions and the guide say the same.
  const signedIn = await mcp(server.url(), token), anonymous = await mcp(server.url());
  t.after(() => Promise.all([signedIn.client.close(), anonymous.client.close()]));
  for (const name of READS) assert.ok(signedIn.names.includes(name), name);
  for (const name of ORDERS) assert.ok(!signedIn.names.includes(name) && !anonymous.names.includes(name), name + ' is not offered');
  const said = signedIn.client.getInstructions() + (await signedIn.call('guide', { topic: 'all' })).text + signedIn.tools.map((tool) => tool.description).join(' ');
  for (const name of ORDERS) assert.ok(!said.includes(name), 'nothing shown to an agent names ' + name);
  assert.ok(said.includes('FOUNDER') && said.includes('founder_only'));
  for (const name of ORDERS) {
    const refused = await signedIn.call(name, { id: thing.id, site: 'jezero', action: { kind: 'go_to', pos: [1, 1] }, steps: [] }).catch((error) => ({ text: String(error.message), error: true }));
    assert.ok(refused.error, name + ' cannot be called');
  }
  const seen = JSON.parse((await signedIn.call('site_things', { site: 'jezero', pos: [0, 0], radius_m: 64 })).text);
  assert.ok(Array.isArray(seen.things));
  assert.equal(JSON.parse((await signedIn.call('machine_get', { id: thing.id })).text).thing.id, thing.id);
  assert.equal((await signedIn.call('land_get', {})).text, 'bad_input: site: required', 'there are no parcels of one’s own to list');

  // None of that changed the world or made the scheduler plan anything.
  const after = await status();
  // (The stream this test opened is still counted as a follower.)
  const quiet = (sites) => Object.fromEntries(Object.entries(sites).map(([id, { followers, ...rest }]) => [id, rest]));
  assert.deepEqual(quiet(after.sites), quiet(before.sites), 'no event was stored and nothing changed state');
  assert.equal(after.turn.jobs, before.turn.jobs, 'no planning was done');
  assert.equal(after.epoch, before.epoch);

  // The lead's door: off without the key, shut to a wrong one, open to the right one.
  assert.equal((await server.request('/api/admin/world/machines')).status, 401);
  assert.equal((await server.request('/api/admin/world/machines', { headers: { Authorization: 'Bearer ' + 'x'.repeat(40) } })).status, 401);
  assert.equal((await server.request('/api/admin/world/machines', { token })).status, 401, 'a player’s session is not the key');
  const listed = await server.json('/api/admin/world/machines?site=jezero', { headers: admin });
  assert.equal(listed.mode, 'founder');
  assert.ok(Array.isArray(listed.machines));
  assert.deepEqual(await server.json('/api/admin/world/machines/no-such-machine/program', { method: 'PUT', headers: admin, body: { steps: [{ kind: 'wait', seconds: 5 }] } }, 404), { error: 'not_found' });
  const refusedProgram = await server.json(`/api/admin/world/machines/${thing.id}/program`, { method: 'PUT', headers: admin, body: { steps: [{ kind: 'fly' }] } }, 400);
  assert.deepEqual([refusedProgram.error, refusedProgram.field], ['bad_program', 'steps[0].kind']);
});

test('founder mode: streams are counted against the read limit and capped per address group with their own codes', { timeout: 60000 }, async (t) => {
  delete process.env.ADF_WORLD;
  const server = await fixture(t, { worldProviders: providers() });
  // Reads are counted by the clock's minute: hold the clock inside one.
  const minute = Math.floor(Date.now() / 60000) * 60000;
  t.mock.method(Date, 'now', () => minute);
  const open = () => fetch(server.url() + '/api/sites/jezero/events?since=0&x=0&z=0&radius_m=128');
  const held = [];
  t.after(() => Promise.all(held.map((response) => response.body.cancel().catch(() => {}))));
  for (let i = 0; i < FOUNDER_STREAM.per_address; i++) {
    const response = await open();
    assert.equal(response.status, 200, 'stream ' + (i + 1));
    held.push(response);
  }
  const extra = await open();
  assert.equal(extra.status, 429);
  assert.deepEqual(await extra.json(), { error: 'too_many_streams' });
  // Connecting is a read: a client that reconnects in a loop runs out of reads, not the server out of patience.
  let limited = 0;
  await Promise.all(Array.from({ length: 130 }, () => open().then(async (response) => {
    const body = await response.json();
    limited += response.status === 429 && body.error === 'rate_limit';
  })));
  assert.ok(limited >= 10, limited + ' connects were refused by the read limit');
});

test('open mode: the tools that give orders are offered, and reads are limited', { timeout: 90000 }, async (t) => {
  process.env.ADF_WORLD = 'open';
  process.env.ADF_DEV_PLACE = '1';
  t.after(() => { delete process.env.ADF_WORLD; delete process.env.ADF_DEV_PLACE; });
  const server = await fixture(t, { worldProviders: providers() });
  const { token, player } = await server.signup('OPENMODE');
  const design = server.putDesign(player.id, sample);
  const placed = await server.json('/api/sites/jezero/test-placement', { method: 'POST', token, body: { design_id: design.id, pos: [3000, 3000], plot: { pos: [3000, 3000] } } }, 201);
  const run = await server.json(`/api/machines/${placed.thing.id}/command`, { method: 'POST', token, body: { kind: 'go_to', pos: [3010, 3000] } });
  assert.equal(run.thing.status, 'waiting');
  const { client, names, tools } = await mcp(server.url(), token);
  t.after(() => client.close());
  for (const name of [...READS, ...ORDERS]) assert.ok(names.includes(name), name);
  assert.ok(client.getInstructions().includes('machine_command'));
  // The door that lets a write past the read budget (api.js) knows every tool that changes something, and no other.
  assert.deepEqual(tools.filter((tool) => tool.annotations.readOnlyHint === false).map((tool) => tool.name).sort(), [...MCP_WRITES].filter((name) => !name.startsWith('claim_')).sort());
  for (const name of ['claim_register', 'claim_release']) assert.ok(!names.includes(name));
  assert.deepEqual(await server.json('/api/sites/jezero/events?since=0', {}, 400), { error: 'region_required' });
  assert.deepEqual(await server.json('/api/sites/jezero/events?since=0&x=0&z=0&radius_m=1025', {}, 400),
    { error: 'bad_input', field: 'radius_m', reason: 'expected a number from 1 to 1024 m', detail: { min: 1, max: 1024 } });
  const stream = await fetch(server.url() + '/api/sites/jezero/events?since=0&x=0&z=0&radius_m=1024', { signal: AbortSignal.timeout(3000) });
  assert.equal(stream.status, 200);
  await stream.body.cancel().catch(() => {});
  // 120 reads a minute per address group, by the clock: hold it inside one minute.
  const minute = Math.floor(Date.now() / 60000) * 60000;
  t.mock.method(Date, 'now', () => minute);
  let limited = 0;
  await Promise.all(Array.from({ length: 150 }, () => server.request('/api/sites/jezero/changes?since=0').then((r) => { limited += r.status === 429; })));
  assert.ok(limited >= 20 && limited <= 150, limited + ' of 150 refused');
  assert.equal((await server.request('/api/machines/' + placed.thing.id)).status, 429);
});
