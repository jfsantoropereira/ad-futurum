// Load refusals end to end: over HTTP and MCP the caller gets the code, the failures,
// and the field, reason and numbers behind them (round 2, 12).
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { designContent } from '../input.js';
import { computeDesign } from '../../shared/design.js';
import { fixture } from './fixture.js';

process.env.ADF_WORLD = 'off';
const post = (body, token) => ({ method: 'POST', body, token });
const bulky = { format: 'adf/0', name: 'Bulky', kind: 'structure', parts: [
  { type: 'box', material: 'fabric', size: [0.002, 0.002, 0.002], array: { count: [599, 1, 1], step: [0.003, 0, 0] } },
  { type: 'box', material: 'fabric', shell: 0.001, size: [7, 7, 7] }] };

async function setup(t, name) {
  const f = await fixture(t);
  const { token, player } = await f.signup(name);
  const stock = (await f.json('/api/designs?published=1&limit=100')).designs.filter((d) => d.owner.name === 'FOUNDER');
  const id = (designName) => stock.find((d) => d.name === designName).id;
  return { f, token, player, id };
}

test('over HTTP: plot_full, packing_budget and invalid_design carry field, reason and detail', async (t) => {
  const { f, token, player, id } = await setup(t, 'Http Loader');
  const reactor = id('Reactor unit');
  const plot = await f.json('/api/manifest/items', post({ design_id: reactor, add: 1 }, token), 409);
  assert.equal(plot.error, 'plot_full');
  assert.equal(plot.field, 'design_id');
  assert.match(plot.reason, /can never ship: its keep-out radius of 200 m/);
  assert.equal(plot.detail.keep_out_m, 200);
  assert.equal(plot.detail.can_ship, false);
  assert.deepEqual(plot.failures, [{ design_id: reactor, qty: 1, reason: 'plot_full' }]);

  const saved = await f.json('/api/designs', post({ design: bulky }, token));
  assert.equal(saved.can_ship, false);
  assert.equal(saved.cannot_ship.code, 'packing_budget');
  const budget = await f.json('/api/manifest/items', post({ design_id: saved.id, add: 1 }, token), 409);
  assert.equal(budget.error, 'packing_budget');
  assert.equal(budget.reason, 'it can never ship: the search for an off-centre fit in the bay reached its work limit before it found one');
  assert.equal(budget.detail.fits_alone, false);

  // A design that fails current validation, put in the hold as an older server could have.
  const broken = { format: 'adf/0', name: 'Broken', kind: 'structure', parts: [{ type: 'box', size: [0, 1, 1], material: 'aluminum' }] };
  assert.equal(computeDesign(broken).ok, false);
  const { id: brokenId, json } = designContent(broken);
  const db = new DatabaseSync(path.join(f.dir, 'data', 'adf.db'));
  t.after(() => db.close());
  const ship = db.prepare('SELECT id FROM ships WHERE account_id = ? AND number = 2').get(player.id).id;
  db.prepare('INSERT INTO designs VALUES (?, ?)').run(brokenId, json);
  db.prepare('INSERT INTO design_owners VALUES (?, ?, ?, 0, ?, 1)').run(player.id, brokenId, 'Broken', new Date().toISOString());
  const invalid = await f.json('/api/manifest/items', post({ design_id: brokenId, add: 1, ship: 2 }, token), 409);
  assert.equal(invalid.error, 'invalid_design');
  assert.equal(invalid.field, 'design_id');
  assert.match(invalid.reason, /fails current validation; design_validate with its id says why/);
  assert.equal(invalid.detail.design_id, brokenId);
  assert.equal(db.prepare('SELECT count(*) AS n FROM ship_cargo WHERE ship_id = ?').get(ship).n, 0);
});

test('over MCP: manifest_add refusals carry the code and failures, and the same reason and detail as HTTP', async (t) => {
  const { f, token, id } = await setup(t, 'Mcp Loader');
  const client = new Client({ name: 'cargo-e2e', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(f.url() + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
  t.after(() => client.close());
  const reactor = id('Reactor unit');
  const http = await f.json('/api/manifest/items', post({ design_id: reactor, add: 1, ship: 2 }, token), 409);
  const rejected = await client.callTool({ name: 'manifest_add', arguments: { design_id: reactor } });
  assert.equal(rejected.isError, true);
  const data = rejected.structuredContent ?? JSON.parse(rejected.content[0].text);
  assert.equal(data.error, 'plot_full');
  assert.deepEqual(data.failures, http.failures);
  await t.test('reason and detail reach the MCP caller', () => {
    assert.equal(data.field, 'design_id');
    assert.equal(data.reason, http.reason);
    assert.deepEqual(data.detail, http.detail);
  });
  assert.match(rejected.content[0].text, /^plot_full: design_id: .*can never ship/);
  assert.equal(data.detail.max_keep_out_m, 59);
  // A design wider than the bay: the save's own text says it cannot ship.
  const slab = { format: 'adf/0', name: 'Wide slab', kind: 'structure', parts: [{ type: 'box', material: 'aluminum', size: [9, 0.2, 9] }] };
  const saved = await client.callTool({ name: 'design_save', arguments: { design: slab } });
  assert.equal(saved.structuredContent.can_ship, false);
  assert.match(saved.content[0].text, /^Cannot ship: /m);
});
