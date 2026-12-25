import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { computeDesign } from '../../shared/design.js';
import { MCP_BATCH } from '../input.js';
import { buildAdf1, fixture, sample, sampleAdf1 } from './fixture.js';

// A tool reply's JSON: a refusal's data, or the text a reply is sent as.
const data = (reply) => reply.structuredContent ?? JSON.parse(reply.content[0].text);

const pngSignature = '89504e470d0a1a0a';
const mcpHeaders = { Accept: 'application/json, text/event-stream' };
const rpc = (method, params) => ({ jsonrpc: '2.0', id: 1, method, params });
const toolCall = (name, args = {}) => rpc('tools/call', { name, arguments: args });
const initialize = rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'link-test', version: '1' } });

test('the SDK uses the MCP link alone to act as the player until the key is revoked', async (t) => {
  const f = await fixture(t, { env: {} });
  const { player, token } = await f.signup('SDK Link Pilot');
  const design = await f.json('/api/designs', { method: 'POST', token, body: { design: { format: 'adf/0', name: 'Crate', kind: 'structure', parts: [{ type: 'box', size: [1, 1, 1], material: 'aluminum' }] } } });
  const { key, mcp: { link } } = await f.json('/api/auth/keys', { method: 'POST', token, body: {} }, 201);
  const client = new Client({ name: 'link-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(link)));
  assert.match(client.getInstructions(), /Start with guide/);
  const { tools } = await client.listTools();
  assert.ok(tools.some(({ name }) => name === 'design_save'));
  const mine = { name: 'design_list', arguments: { owner: 'me' } };
  const mineNow = data(await client.callTool(mine));
  assert.deepEqual(mineNow.designs.map(({ id, owner }) => ({ id, owner })), [{ id: design.id, owner: player }]);
  assert.equal((await f.json('/api/world')).presence.agents, 1);

  assert.equal((await f.request(`/api/auth/keys/${key.id}`, { method: 'DELETE', token })).status, 204);
  await assert.rejects(client.callTool(mine), { code: 401, message: /auth_required/ });
  const route = new URL(link).pathname;
  for (const body of [initialize, rpc('tools/list')]) {
    assert.deepEqual(await f.json(route, { method: 'POST', body, headers: mcpHeaders }, 401), { error: 'auth_required' });
  }
});

test('the MCP link accepts only agent keys and ignores the Authorization header', async (t) => {
  const admin = 'test-only-admin-secret';
  const f = await fixture(t, { env: { ADF_ADMIN_KEY: admin } });
  const { player, token } = await f.signup('Link Pilot');
  const created = await f.json('/api/auth/keys', { method: 'POST', token, body: {} }, 201);
  const route = new URL(created.mcp.link).pathname;
  const post = (body, token) => ({ method: 'POST', body, token, headers: mcpHeaders });
  assert.ok((await f.json(route, post(initialize, 'ignored'))).result.serverInfo);
  const linked = await f.json(route, post(rpc('tools/list'), 'ignored'));
  assert.deepEqual(linked, await f.json('/mcp', post(rpc('tools/list'), created.secret)));
  assert.equal((await f.json('/api/world')).presence.agents, 1);
  const publicList = await f.json('/mcp', post(rpc('tools/list')));
  assert.ok(publicList.result.tools.some(({ name }) => name === 'guide'));
  assert.ok(publicList.result.tools.every(({ name }) => name !== 'design_save'));

  const { ticket } = await f.json('/api/events/ticket', post(undefined, token));
  const malformed = [token, ticket, 'a'.repeat(64), 'adfk_short', `${created.secret}/extra`, '%61' + created.secret.slice(1)];
  for (const tail of malformed) {
    assert.deepEqual(await f.json(`/mcp/${tail}`, post(initialize, created.secret), 404), { error: 'Endpoint not found' });
  }
  // No answer of ours repeats an address: a path that is nobody's gets two words.
  const nowhere = await f.request('/no/such/place-' + 'z'.repeat(20));
  assert.equal(nowhere.status, 404);
  assert.equal(await nowhere.text(), 'Not found');
  // The plain address with a trailing slash is the plain address, as it was before links.
  assert.deepEqual(await f.json('/mcp/', post(rpc('tools/list'), created.secret)), linked);
  assert.deepEqual(await f.json('/mcp/', post(rpc('tools/list'))), publicList);
  assert.equal((await f.request('/mcp/', { headers: mcpHeaders })).status, 405);
  // A key in any other address is refused before anything can print or echo it.
  for (const stray of [`//mcp/${created.secret}`, `/.well-known/oauth-protected-resource/mcp/${created.secret}`,
    `/mcpx/${created.secret}`, `/api/world?k=${created.secret}`, `/mcp%2F${created.secret}`,
    `/x/%61dfk_${created.secret.slice(5)}`, `${route}?k=${created.secret}`, `${route}?k=%61dfk_${created.secret.slice(5)}`]) {
    for (const method of ['GET', 'POST']) {
      const response = await f.request(stray, { method, headers: mcpHeaders });
      assert.equal(response.status, 404);
      assert.equal(await response.text(), '{"error":"Endpoint not found"}');
    }
  }
  const dead = async (path) => {
    for (const body of [initialize, rpc('tools/list'), toolCall('guide'), {}]) {
      assert.deepEqual(await f.json(path, post(body, token), 401), { error: 'auth_required' });
    }
  };
  await dead('/mcp/adfk_' + 'A'.repeat(43));
  const rotated = await f.json(`/api/auth/keys/${created.key.id}/rotate`, post(undefined, token));
  await dead(route);
  const next = new URL(rotated.mcp.link).pathname;
  assert.deepEqual(await f.json(next, post(rpc('tools/list'))), linked);

  assert.equal((await f.request(`/api/admin/accounts/${player.id}/suspend`, post(undefined, admin))).status, 204);
  await dead(next);
});

test('MCP link credentials stay out of stdout, stderr and responses', async (t) => {
  const f = await fixture(t, { env: {}, readBudget: {
    run(req, fn, kind) {
      if (kind === 'design') throw new Error(`forced tool error at ${req.url} (${req.originalUrl}), Authorization: ${req.get('Authorization')}`);
      return fn();
    },
  } });
  const { token } = await f.signup('Link Log Pilot');
  const { secret, mcp: { link } } = await f.json('/api/auth/keys', { method: 'POST', token, body: {} }, 201);
  const route = new URL(link).pathname;
  const stdout = [], stderr = [];
  const capture = (stream, output) => t.mock.method(stream, 'write', (chunk) => {
    output.push(String(chunk));
    return true;
  });
  const captured = [capture(process.stdout, stdout), capture(process.stderr, stderr)];
  const post = (body) => ({ method: 'POST', body, headers: mcpHeaders });
  const check = async (response, status) => {
    const body = await response.text();
    for (const text of [body, JSON.stringify([...response.headers])]) {
      assert.ok(!text.includes(secret) && !text.includes(secret.slice(5)), 'credential in MCP response');
    }
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    return JSON.parse(body);
  };
  try {
    const guide = await check(await f.request(route, post(toolCall('guide', { topic: 'limits' }))), 200);
    assert.match(guide.result.content[0].text, /connect with the player's MCP link/);
    const failed = await check(await f.request(route, post(toolCall('design_list', { owner: 'me' }))), 200);
    assert.equal(failed.result.isError, true);
    assert.deepEqual(data(failed.result), { error: 'internal_error' });
    const badBody = await fetch(link, { method: 'POST', headers: { ...mcpHeaders, 'Content-Type': 'application/json' }, body: '{' });
    assert.deepEqual(await check(badBody, 400), { error: 'Invalid request' });
    const batch = Array.from({ length: MCP_BATCH + 1 }, (_, id) => ({ ...rpc('tools/list'), id }));
    assert.equal((await check(await f.request(route, post(batch)), 400)).error.message, 'batch_too_large');
    assert.deepEqual(await check(await f.request(`${route}/extra`, post(initialize)), 404), { error: 'Endpoint not found' });
    const get = await f.request(route);
    assert.equal(get.headers.get('allow'), 'POST');
    const plain = await f.request('/mcp');
    assert.equal(plain.status, 405);
    assert.deepEqual(await check(get, 405), await plain.json());
  } finally {
    for (const write of captured) write.mock.restore();
  }
  for (const output of [stdout, stderr]) {
    const logged = output.join('');
    assert.ok(!logged.includes(secret) && !logged.includes(secret.slice(5)), 'credential in server logs');
  }
  assert.match(stderr.join(''), /forced tool error at \/mcp \(\/mcp\), Authorization: undefined/);
});

test('stateless HTTP MCP client designs, renders and packs the sample rover', { timeout: 60000 }, async (t) => {
  const f = await fixture(t, { dev: true, publicUrl: 'https://colony.example/' });
  const { player, token } = await f.signup('SDK Rover');
  const url = new URL(f.url() + '/mcp');
  const client = new Client({ name: 'adf-server-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  t.after(() => client.close());
  assert.equal((await f.request('/mcp', { method: 'POST', body: {} })).status, 401);
  await client.connect(transport);
  assert.equal(transport.sessionId, undefined);
  assert.match(client.getInstructions(), /Start with guide/);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    'guide', 'catalog', 'design_validate', 'design_save', 'design_get', 'design_list',
    'design_preview', 'design_publish', 'design_unpublish', 'design_delete', 'ships_list', 'ships_launch', 'manifest_get', 'manifest_add',
    'manifest_remove', 'manifest_set_mode', 'site_choose', 'world_status',
    // The engine's default mode is founder: its reading tools, and none that give orders.
    'site_snapshot', 'site_changes', 'machine_get', 'terrain_scan', 'site_minerals', 'site_things', 'land_get',
    // The economy's reads.
    'site_energy', 'machine_energy', 'machine_recharges', 'site_balances', 'site_leaderboard', 'balance_get', 'site_ledger', 'site_gifts',
    'site_books',
    // V3 read-only tools (mutating V3 tools stay gated behind open mode).
    'design_evaluate_v3', 'design_export', 'design_prove', 'terrain_export',
    'bubble_status', 'machine_ml_endpoint',
    'site_thermal', 'machine_thermal',
    'flights_list', 'flight_plan',
  ].sort());
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content?.[0]?.text);
    return result;
  };
  const guide = (await call('guide', { topic: 'design' })).content[0].text + (await call('guide', { topic: 'cargo' })).content[0].text;
  assert.match(guide, /# Design format `adf\/0`/);
  assert.match(guide, /manifest_set_mode/);
  assert.match(guide, /three Starships.*ship 1, 2 or 3/);
  assert.match(guide, /bad_design_field and its path, for example parts\[0\]\.pos/);
  assert.match(guide, /earlier version counts toward your quota/);
  assert.match(guide, /plot_full.*ship_landed/s);
  const descriptions = new Map(tools.map(({ name, description }) => [name, description]));
  assert.match(descriptions.get('design_validate'), /empty machine on level loose soil/);
  assert.match(descriptions.get('design_get'), /fails current validation can still be read and deleted/);
  assert.match(descriptions.get('design_save'), /earlier version counts toward your quota/);
  assert.match(descriptions.get('manifest_add'), /invalid_design.*design_validate.*manifest_remove.*ship_landed/);
  assert.ok(guide.includes(sample.name));
  assert.ok(data(await call('catalog')).materials.aluminum);
  await buildAdf1(sampleAdf1);
  const validated = await call('design_validate', { design: sampleAdf1 });
  const { can_ship, cannot_ship, keep_out_m, ...validatedStats } = data(validated);
  assert.equal(can_ship, false);
  assert.equal(cannot_ship?.code, 'unproved_vehicle');
  assert.ok(keep_out_m > 0);
  assert.equal(validatedStats.ok, true);
  assert.equal(validatedStats.format, 'adf/1');
  const saved = await call('design_save', { design: sampleAdf1 });
  const { id, stats, viewer_url } = data(saved);
  assert.match(id, /^[a-f0-9]{12}$/);
  assert.deepEqual(stats, validatedStats);
  assert.equal(viewer_url, `https://colony.example/#/factory/${id}`);
  assert.deepEqual(data(saved).preview_urls, {
    iso: `https://colony.example/api/designs/${id}/preview.png?view=iso`,
    side: `https://colony.example/api/designs/${id}/preview.png?view=side`,
  });
  assert.ok(saved.content[0].text.includes(sampleAdf1.name));
  assert.match(saved.content[0].text, /Drive budget .* W\. Empty on level loose soil, .* km on a full battery\./);

  await Promise.all(['iso', 'side'].map(async (view) => {
    const index = saved.content.findIndex(({ type, text }) => type === 'text' && text === view);
    // This is the one test that draws in the real browser. The save says so if a picture was not ready in time; asking again gets it.
    if (index === -1) assert.ok(saved.content.some(({ text }) => text?.startsWith(`${view} picture `)));
    let response;
    while ((response = await f.request(`/api/designs/${id}/preview.png?view=${view}`, { token })).status !== 200) {
      assert.ok([202, 503, 504].includes(response.status), 'preview answered ' + response.status);
      await pause(200);
    }
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    const png = Buffer.from(await response.arrayBuffer());
    assert.equal(png.subarray(0, 8).toString('hex'), pngSignature);
    assert.equal(png.readUInt32BE(16), 640);
    assert.equal(png.readUInt32BE(20), 480);
    assert.deepEqual(await readFile(path.join(f.dir, 'data', 'previews', `${id}-${view}-640x480.png`)), png);
    if (index !== -1) {
      const image = saved.content[index + 1];
      assert.equal(image.mimeType, 'image/png');
      assert.deepEqual(Buffer.from(image.data, 'base64'), png);
    }
  }));
  assert.equal((await call('design_preview', { id, view: 'iso' })).content[0].type, 'image');

  const active = data(await call('design_list', { owner: 'me', limit: 1 }));
  assert.equal(active.designs[0].id, id);
  const fetched = data(await call('design_get', { id }));
  assert.deepEqual(fetched.design, sampleAdf1);
  assert.deepEqual(fetched.owner, player);
  assert.equal(data(await call('design_publish', { id })).published, true);

  const selected = data(await call('site_choose', { site: 'korolev' }));
  assert.equal(selected.site, 'korolev');
  // Unproved adf/1 vehicles are blocked until proved on the proving ground.
  const unproved = await client.callTool({ name: 'manifest_add', arguments: { design_id: id, qty: 1 } });
  assert.equal(unproved.isError, true);
  assert.equal(data(unproved).error, 'unproved_vehicle');
  f.proveDesign(id);
  const manifest = data(await call('manifest_add', { design_id: id, qty: 1 }));
  assert.equal(manifest.fits, true);
  assert.equal(manifest.ship.site, 'korolev');
  assert.deepEqual(manifest.items.map(({ design_id, qty }) => [design_id, qty]), [[id, 1]]);
  // A load change answers what is aboard and the room left; where each piece sits is manifest_get's.
  assert.deepEqual([manifest.placements, manifest.placements_count], [undefined, 1]);
  const whole = data(await call('manifest_get'));
  assert.equal(whole.placements[0].tilt, 'none');
  const { placements, ship: bay, ...rest } = whole;
  assert.deepEqual({ ...rest, ship: { number: bay.number, site: bay.site }, placements_count: placements.length }, manifest);
  assert.deepEqual(await f.json('/api/manifest', { token }), whole);
  assert.equal(data(await call('world_status')).ships.korolev, 1);
  assert.deepEqual(data(await call('manifest_remove', { design_id: id })).items, []);

  assert.equal(data(await call('manifest_set_mode', { mode: 'pallets' })).mode, 'pallets');
  await call('manifest_add', { design_id: id, qty: 1, slot: 5 });
  await call('manifest_add', { design_id: id, qty: 2, slot: 'any' });
  const pallets = data(await call('manifest_get'));
  assert.deepEqual(pallets.placements.map(({ slot }) => slot), [0, 5]);
  const rejected = await client.callTool({ name: 'manifest_add', arguments: { design_id: id, qty: 1000, slot: 5 } });
  assert.equal(rejected.isError, true);
  const { reason: why, ...refusal } = data(rejected);
  assert.deepEqual(refusal, {
    error: 'piece_limit', field: 'design_id', failures: [{ design_id: id, qty: 999, slot: 5, reason: 'piece_limit' }],
    detail: { adding: 999, design_id: id, max_pieces: 240, pieces_aboard: 2 },
  });
  assert.match(why, /240/);
  assert.deepEqual(data(await call('manifest_remove', { design_id: id, slot: 0 })).items.map(({ slot }) => slot), [5]);
  assert.deepEqual(await f.json('/api/manifest', { token }), data(await call('manifest_get')));

  // count is relative to what the ship holds when the call arrives
  const crate = { format: 'adf/0', name: 'MCP crate', parts: [{ type: 'box', material: 'aluminum', size: [0.4, 0.4, 0.4] }] };
  const { id: small } = await f.json('/api/designs', { method: 'POST', token, body: { design: crate } });
  await f.json('/api/manifest/items', { method: 'POST', token, body: { design_id: small, qty: 4, slot: 5 } });
  const added = data(await call('manifest_add', { design_id: small, count: 2, slot: 5 }));
  assert.deepEqual(added.items.filter((it) => it.design_id === small).map(({ slot, qty }) => [slot, qty]), [[5, 6]]);
  assert.equal(data(await call('manifest_add', { design_id: small, slot: 5 })).items.find((it) => it.design_id === small).qty, 7);
  const removed = data(await call('manifest_remove', { design_id: small, count: 3, slot: 5 }));
  assert.deepEqual(removed.items.filter((it) => it.design_id === small).map(({ slot, qty }) => [slot, qty]), [[5, 4]]);
  assert.equal(removed.version, added.version + 2);
  const both = await client.callTool({ name: 'manifest_add', arguments: { design_id: small, count: 1, qty: 1 } });
  assert.equal(both.isError, true);
  assert.ok(!data(await call('manifest_remove', { design_id: small, count: 100 })).items.some((it) => it.design_id === small));
});
