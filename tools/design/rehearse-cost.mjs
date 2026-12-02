// Exercise cost-bearing HTTP and MCP responses against a copy of the latest backup.
// Run with: node tools/design/rehearse-cost.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { mountApi, sendError } from '../../server/api.js';
import { makeKey } from '../../server/auth.js';
import { recommendedPrice } from '../../server/econ/recommendation.js';
import { designContent } from '../../server/input.js';
import { makeReadBudget } from '../../server/read-budget.js';
import { openStore } from '../../server/storage.js';
import { computeDesign, DESIGN_STATS_VERSION } from '../../shared/design.js';

const archive = (process.env.ADF_BACKUPS || 'backups/hourly');
const newest = readdirSync(archive).filter((file) => /^adf-\d{8}T\d{4}Z\.db$/.test(file)).sort().at(-1);
assert.ok(newest, 'No hourly backup available');
const source = join(archive, newest);
const root = fileURLToPath(new URL('../../', import.meta.url));
const data = join(root, 'data');
mkdirSync(data, { recursive: true });
const dir = mkdtempSync(join(data, 'design-cost-'));
const copy = join(dir, 'adf.db');
copyFileSync(source, copy);
const store = openStore(dir, 7);
const db = new DatabaseSync(copy);
const removed = /\b(?:shipping_J(?:_per_kg)?|landed_cost_J)\b/;
let server, url;
const clean = (value, label) => assert.doesNotMatch(typeof value === 'string' ? value : JSON.stringify(value), removed, label);
let httpChecks = 0, mcpChecks = 0;
const { token, keyHash } = makeKey();
const auth = { Authorization: 'Bearer ' + token };

async function request(route, body) {
  const res = await fetch(url + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...auth, ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(route === '/mcp' && { Accept: 'application/json, text/event-stream' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, route + ' ' + text.slice(0, 250));
  clean(text, route);
  return JSON.parse(text);
}
async function http(route, body) {
  httpChecks++;
  return request(route, body);
}
async function mcp(name, args = {}) {
  const reply = await request('/mcp', { jsonrpc: '2.0', id: ++mcpChecks, method: 'tools/call', params: { name, arguments: args } });
  assert.ok(reply.result && !reply.result.isError, JSON.stringify(reply).slice(0, 350));
  // A plain reply is JSON text only: the server sends each reply once.
  const { structuredContent, content } = reply.result;
  if (structuredContent) return structuredContent;
  try { return JSON.parse(content[0].text); } catch { return content; }
}

try {
  const rows = db.prepare('SELECT d.id, d.json, s.version, s.stats_json FROM designs d LEFT JOIN design_stats s ON d.id = s.design_id ORDER BY d.id').all();
  assert.ok(rows.length, 'Backup holds no designs');
  const baselineVersions = {};
  let historicalRowsWithShipping = 0, privateDesignsGranted = 0, checkedRecommendations = 0;
  const player = store.createPlayer('Design Cost Rehearsal', keyHash);
  for (const { id, json, version, stats_json } of rows) {
    const old = stats_json && JSON.parse(stats_json);
    baselineVersions[version ?? 'missing'] = (baselineVersions[version ?? 'missing'] ?? 0) + 1;
    if (stats_json && removed.test(stats_json)) historicalRowsWithShipping++;
    if (!store.design(id)) {
      store.transaction(() => store.putDesign(player.id, { id, json, name: JSON.parse(json).name }));
      privateDesignsGranted++;
    }
    if (old?.ok) {
      assert.equal(recommendedPrice(store.econ, { design_id: id }), old.cost_J, id);
      checkedRecommendations++;
    }
  }

  // Version 4 was newer than the backup on the first run of this rehearsal.
  // Verify that a v4 row is refreshed too, even when MCP is its first reader.
  const draft = { name: 'Design Cost Rehearsal Draft', parts: [{ type: 'box', material: 'steel', size: [1, 1, 1], pos: [0, 0.5, 0] }] };
  const entry = designContent(draft), expected = computeDesign(draft);
  store.transaction(() => store.putDesign(player.id, { ...entry, stats: expected }));
  db.prepare('UPDATE design_stats SET version = 4, stats_json = ? WHERE design_id = ?')
    .run(JSON.stringify({ ...expected, shipping_J: 39250000000000, landed_cost_J: 39485500000000 }), entry.id);

  const app = express();
  let previewRequests = 0;
  const previews = { get: async (_, __, json) => {
    clean(json, 'geometry passed to preview renderer');
    previewRequests++;
    // Exercise the API and MCP picture replies without a Chromium process.
    return { png: Buffer.from('89504e470d0a1a0a', 'hex') };
  } };
  await mountApi(app, { root, store, publicUrl: () => url, previews, stage: { mode: 'off', enabled: false },
    readBudget: makeReadBudget({ clock: () => 0 }) });
  app.use(sendError);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + server.address().port;

  const stale = await mcp('design_get', { id: entry.id });
  assert.deepEqual(stale.stats, expected);
  assert.equal(db.prepare('SELECT version FROM design_stats WHERE design_id = ?').get(entry.id).version, DESIGN_STATS_VERSION);
  for (const [i, { id, json, stats_json }] of rows.entries()) {
    const get = () => http('/api/designs/' + id), tool = () => mcp('design_get', { id });
    const one = await (i % 2 ? tool() : get()), two = await (i % 2 ? get() : tool());
    assert.deepEqual(one, two, id);
    assert.deepEqual(one.design, JSON.parse(json), id);
    const old = stats_json && JSON.parse(stats_json);
    if (old?.ok && one.stats.ok) assert.equal(one.stats.cost_J, old.cost_J, id);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM design_stats WHERE version <> ?').get(DESIGN_STATS_VERSION).n, 0);

  const catalog = await http('/api/catalog');
  assert.deepEqual(await mcp('catalog'), catalog);
  await mcp('guide');
  await request('/mcp', { jsonrpc: '2.0', id: ++mcpChecks, method: 'tools/list', params: {} });
  for (const input of [{ design: draft }, { id: entry.id }]) {
    assert.deepEqual(await http('/api/designs/validate', input), expected);
    assert.deepEqual(await mcp('design_validate', input), expected);
  }
  assert.equal((await http('/api/designs', { design: draft })).stats.cost_J, expected.cost_J);
  assert.equal((await mcp('design_save', { design: draft })).stats.cost_J, expected.cost_J);
  assert.equal((await http('/api/designs/' + entry.id + '/publish', {})).stats.cost_J, expected.cost_J);
  assert.equal((await mcp('design_unpublish', { id: entry.id })).stats.cost_J, expected.cost_J);
  assert.equal((await mcp('design_publish', { id: entry.id })).stats.cost_J, expected.cost_J);
  assert.equal((await http('/api/designs/' + entry.id + '/unpublish', {})).stats.cost_J, expected.cost_J);
  await http('/api/designs?limit=100');
  await mcp('design_list', { limit: 100 });
  const ship = store.ship(player.id, 1);
  store.setCargo(ship.id, entry.id, -1, 1);
  assert.equal((await http('/api/manifest')).cost_J, expected.cost_J);
  assert.equal((await mcp('manifest_get')).cost_J, expected.cost_J);
  await mcp('design_preview', { id: entry.id });
  const png = await fetch(url + '/api/designs/' + entry.id + '/preview.png', { headers: auth });
  assert.equal(png.status, 200);
  assert.equal(png.headers.get('Content-Type'), 'image/png');
  assert.equal(Buffer.from(await png.arrayBuffer()).toString('hex'), '89504e470d0a1a0a');
  httpChecks++;

  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  console.log(JSON.stringify({ source, copy, stored_designs_read_over_http_and_mcp: rows.length,
    baseline_versions: baselineVersions, historical_rows_with_shipping: historicalRowsWithShipping,
    synthetic_v4_row_refreshed: true, private_designs_granted_to_test_owner: privateDesignsGranted,
    stored_make_energy_recommendations_checked: checkedRecommendations,
    httpChecks, mcpChecks, previewRequests, removed_field_mentions: 0, integrity: 'ok' }, null, 2));
} finally {
  if (server) await new Promise((done) => server.close(done));
  db.close();
  store.close();
}
