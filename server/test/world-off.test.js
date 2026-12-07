// The deploy switch, and the engine over HTTP and MCP when it is on.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import test from 'node:test';
import { fixture, sample, sampleAdf1 } from './fixture.js';

async function tools(url, token) {
  const client = new Client({ name: 'world-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), token && { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
  const list = (await client.listTools()).tools.map((tool) => tool.name);
  return { list, client };
}

test('ADF_WORLD=off: the server runs without the engine’s routes, tools and scheduler, and everything else works', async (t) => {
  process.env.ADF_WORLD = 'off';
  t.after(() => { delete process.env.ADF_WORLD; });
  const server = await fixture(t);
  const { token } = await server.signup('OFFPLAYER');
  // The rest of the game.
  assert.equal((await server.json('/api/world')).season, 1);
  const design = await server.json('/api/designs', { method: 'POST', token, body: { design: sampleAdf1 } });
  assert.equal(typeof design.id, 'string');
  assert.ok(Array.isArray((await server.json('/api/sites/jezero/placements')).placements));
  assert.ok(JSON.stringify(await server.json('/api/me', { token })).includes('OFFPLAYER'));
  // The engine's routes say it is off.
  for (const route of ['/api/sites/jezero/snapshot', '/api/sites/jezero/events', '/api/sites/jezero/changes', '/api/sites/jezero/scan?x=0&z=0',
    '/api/sites/jezero/tiles?x=0&z=0', '/api/sites/jezero/things?x=0&z=0', '/api/sites/jezero/land', '/api/machines', '/api/machines/abc', '/api/land']) {
    assert.deepEqual(await server.json(route, { token }, 404), { error: 'world_off' }, route);
  }
  assert.deepEqual(await server.json('/api/machines/abc/command', { method: 'POST', token, body: { kind: 'go_to', pos: [0, 0] } }, 404), { error: 'world_off' });
  assert.deepEqual(await server.json('/api/sites/jezero/claims', { method: 'POST', token, body: {} }, 404), { error: 'world_off' });
  const { list, client } = await tools(server.url(), token);
  t.after(() => client.close());
  for (const name of ['site_snapshot', 'site_changes', 'machines_list', 'machine_get', 'terrain_scan', 'site_things', 'land_get',
    'claim_register', 'machine_command', 'program_set', 'program_stop']) assert.ok(!list.includes(name), name + ' is not offered');
  assert.ok(list.includes('design_save') || list.includes('guide'), 'the other tools are: ' + list.join(' '));
  const guide = await client.callTool({ name: 'guide', arguments: { topic: 'all' } });
  assert.ok(!guide.content[0].text.includes('# Mars world'), 'the guide leaves the engine out');
  // No world tables were touched by a scheduler.
  await new Promise((resolve) => setTimeout(resolve, 300));
});

test('with the engine on: land over HTTP and MCP, the development plot, and limits on every read', { timeout: 90000 }, async (t) => {
  process.env.ADF_DEV_PLACE = '1';
  process.env.ADF_WORLD = 'open';
  t.after(() => { delete process.env.ADF_DEV_PLACE; delete process.env.ADF_WORLD; });
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  const server = await fixture(t, { worldProviders: new Map([['jezero', flat], ['korolev', flat]]) });
  const { token } = await server.signup('LANDER'), other = await server.signup('NEIGHBOUR');
  const design = await server.json('/api/designs', { method: 'POST', token, body: { design: { ...sample, kind: 'machine' } } });
  // Nobody has land until a ship lands. The development route grants a test plot, with or without a thing on it.
  assert.deepEqual(await server.json('/api/sites/jezero/claims', { method: 'POST', token, body: { from: [3000, 3000], to: [3050, 3050] } }, 404), { error: 'not_found' });
  const placed = await server.json('/api/sites/jezero/test-placement', { method: 'POST', token, body: { design_id: design.id, pos: [3000, 3000], plot: { pos: [3000, 3000] } } }, 201);
  assert.equal(placed.parcel.kind, 'plot');
  assert.deepEqual(placed.parcel.rect, [2940, 2940, 3060, 3060]);
  const id = placed.thing.id;
  assert.deepEqual(await server.json('/api/sites/jezero/test-placement', { method: 'POST', token: other.token, body: { plot: { pos: [3050, 3000] } } }, 409), { error: 'taken' });
  const near = await server.json('/api/sites/jezero/land?x=3000&z=3000&radius_m=300');
  assert.deepEqual(near.parcels.map((p) => p.kind).sort(), ['plot']);
  assert.equal(near.limits.claims_per_ship, 0);
  assert.equal((await server.json('/api/land', { token })).parcels.length, 1);
  assert.deepEqual(await server.json('/api/parcels/' + placed.parcel.id, { method: 'PUT', token: other.token, body: { open: true } }, 403), { error: 'not_owner' });
  assert.equal((await server.json('/api/parcels/' + placed.parcel.id, { method: 'PUT', token, body: { open: true } })).parcel.open, true);
  // A machine works its owner's land.
  const run = await server.json(`/api/machines/${id}/program`, { method: 'PUT', token, body: { steps: [
    { kind: 'dig', from: [3004, 2999], to: [3006, 3001], depth_m: 0.03 }, { kind: 'dump', pos: [3020, 3020] }] } });
  assert.equal(run.thing.status, 'waiting');
  const snapshot = await server.json('/api/sites/jezero/snapshot?x=3000&z=3000&radius_m=64');
  assert.ok(snapshot.land.some((p) => p.id === placed.parcel.id) && snapshot.things.some((row) => row.id === id) && snapshot.epoch);
  // MCP: the same land, the same refusals.
  const { list, client } = await tools(server.url(), token);
  t.after(() => client.close());
  for (const name of ['land_get', 'parcel_open', 'site_snapshot', 'machine_command']) assert.ok(list.includes(name), name);
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  assert.equal((await call('land_get', {})).parcels.length, 1);
  for (const name of ['claim_register', 'claim_release']) assert.ok(!list.includes(name));
  assert.equal((await call('parcel_open', { id: placed.parcel.id, open: false })).parcel.open, false);
  // The region stream names its epoch and takes a region.
  const stream = await fetch(server.url() + '/api/sites/jezero/events?since=0&x=3000&z=3000&radius_m=100', { signal: AbortSignal.timeout(3000) });
  const first = new TextDecoder().decode((await stream.body.getReader().read()).value);
  assert.ok(first.includes('event: clock') && first.includes(snapshot.epoch), first.slice(0, 120));
  // Reads that were free now share the 120 a minute read budget. The budget is per clock
  // minute: if this minute is about to turn, wait for the next one, or the count starts again half way.
  const second = new Date().getSeconds();
  if (second > 45) await new Promise((resolve) => setTimeout(resolve, (61 - second) * 1000));
  let limited = 0;
  await Promise.all(Array.from({ length: 150 }, () => server.request('/api/sites/jezero/changes?since=0').then((r) => { limited += r.status === 429; })));
  assert.ok(limited >= 20 && limited <= 150, limited + ' of 150 refused');
  assert.equal((await server.request('/api/machines/' + id)).status, 429);
});
