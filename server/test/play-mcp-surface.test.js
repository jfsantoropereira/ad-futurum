// The MCP surface an agent plays through: one refusal shape for every tool, each reply sent
// once, and tool schemas that say what each argument is.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import test from 'node:test';
import { mountApi, sendError } from '../api.js';
import { makeKey } from '../auth.js';
import { ApiError } from '../input.js';
import { makeMarketRuntime } from '../econ/market.js';
import { root } from './fixture.js';
import { harness, make } from './world-fixture.js';

/** An open-mode server on a test world, with a read budget whose reading tools are refused with the error given to refuseReads. */
async function openServer(t) {
  let market, refuse = null;
  const h = await harness(t, { owed: (...args) => market?.bankFloor(...args) ?? 0,
    timers: { next: (skip) => market?.timers.next(skip) ?? null, fire: (...args) => market.timers.fire(...args) } });
  market = makeMarketRuntime(h.store.econ);
  market.attach(h.world);
  // The whole POST is one run and each reading tool in it another: only the tool's is refused.
  let depth = 0;
  const readBudget = {
    admit() {},
    spend() {},
    async run(_req, fn) {
      if (refuse && depth) throw refuse;
      depth++;
      try { return await fn(); } finally { depth--; }
    },
  };
  const app = express();
  let url;
  await mountApi(app, { root, store: h.store, stage: h.world, previews: {}, readBudget, publicUrl: () => url });
  app.use(sendError);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + server.address().port;
  const key = makeKey();
  const ada = h.store.createPlayer('Ada', key.keyHash);
  h.plot(ada, [0, 300]);
  h.add(make('ada-bank', ada, h.design('battery-bank.json'), { kind: 'placement', battery_Wh: 9_000_000 / 3600 }));
  const client = new Client({ name: 'surface-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + key.token } } }));
  t.after(() => client.close());
  return {
    h, ada, client,
    call: (name, args = {}) => client.callTool({ name, arguments: args }),
    refuseReads(error) { refuse = error; },
  };
}

test('every tool refuses in one shape: code, argument, reason and the true wait', async (t) => {
  const { call, refuseReads } = await openServer(t);
  const expect = async (name, args, data, line) => {
    const reply = await call(name, args);
    assert.equal(reply.isError, true, name);
    assert.deepEqual(reply.structuredContent, data, name);
    assert.equal(reply.content.length, 1);
    assert.match(reply.content[0].text, line, name);
  };
  // An argument the tool does not take, on an economy write, a world tool and a design tool alike.
  const unknown = (field, takes) => ({ error: 'bad_input', field, reason: 'unknown argument; this tool takes ' + takes });
  await expect('pay', { site: 'jezero', to: 'x', J: 1_000_000, extra: true }, unknown('extra', 'to, site, J'), /^bad_input: extra: unknown argument; this tool takes to, site, J$/);
  await expect('machine_get', { id: 'ada-bank', verbose: true }, unknown('verbose', 'id'), /^bad_input: verbose: unknown argument/);
  await expect('design_get', { id: 'abcdefabcdef', view: 'iso' }, unknown('view', 'id'), /^bad_input: view: unknown argument/);
  // A wrongly typed argument names itself, where the SDK used to answer with a bare sentence.
  await expect('design_preview', { id: 'abcdefabcdef', w: 'wide' }, { error: 'bad_input', field: 'w', reason: 'expected number, received string' },
    /^bad_input: w: expected number, received string$/);
  await expect('manifest_add', {}, { error: 'bad_input', field: 'design_id', reason: 'required' }, /^bad_input: design_id: required$/);
  // A sentence is no code: the agent gets a code, the argument and the sentence as the reason.
  await expect('design_get', { id: 'abcdefabcdef' }, { error: 'design_not_found', field: 'id', reason: 'Design not found' },
    /^design_not_found: id: Design not found\. Find your designs/);
  await expect('manifest_add', { design_id: 'abcdefabcdef', count: 1 }, { error: 'design_not_found', field: 'design_id', reason: 'Design not found' },
    /^design_not_found: design_id: Design not found/);
  // The same shape from a world tool, which used to answer with JSON text.
  // The engine says which kind is wrong and which there are (shared/sim/explain.js).
  await expect('machine_command', { id: 'ada-bank', action: { kind: 'fly' } },
    { error: 'bad_input', field: 'action.kind', reason: 'unknown kind "fly"; allowed: go_to, dig, dump, stockpile, grade, sinter, charge, discharge, transfer, deploy, build, refine', detail: { allowed: 'go_to, dig, dump, stockpile, grade, sinter, charge, discharge, transfer, deploy, build, refine' } },
    /^bad_input: action\.kind: unknown kind "fly"; allowed: go_to, dig/);

  // A limit keeps its own code and tells the wait the server knows. `throttled` (the planning share)
  // used to reach machine tools as rate_limit with a made-up second.
  refuseReads(Object.assign(new ApiError(429, 'throttled'), { retryAfter: 42 }));
  const throttled = await call('machine_get', { id: 'ada-bank' });
  assert.equal(throttled.structuredContent.error, 'throttled');
  assert.equal(throttled.structuredContent.retry_after_s, 42);
  assert.match(throttled.content[0].text, /^throttled: retry after 42 s\. Your planning share/);
  // Without a known wait, none is made up.
  refuseReads(new ApiError(429, 'throttled'));
  const unknownWait = await call('machine_get', { id: 'ada-bank' });
  assert.equal(unknownWait.structuredContent.retry_after_s, undefined);
  assert.doesNotMatch(unknownWait.content[0].text, /retry after/);
  // A sentence from an older limit becomes rate_limit with its wait.
  refuseReads(Object.assign(new ApiError(429, 'Rate limit reached'), { retryAfter: 13 }));
  await expect('site_balances', { site: 'jezero' }, { error: 'rate_limit', reason: 'Rate limit reached', retry_after_s: 13 },
    /^rate_limit: Rate limit reached: retry after 13 s\. Too many calls/);
  // The per-second ceiling is a second by its nature.
  refuseReads(new ApiError(503, 'overloaded'));
  assert.equal((await call('site_things', { site: 'jezero', pos: [0, 300] })).structuredContent.retry_after_s, 1);
  // A refusal with numbers carries them in the data and in the text.
  refuseReads(Object.assign(new ApiError(409, 'plot_full'), { field: 'count', reason: 'no room on the plot', detail: { keep_out_m: 200 } }));
  const full = await call('site_things', { site: 'jezero', pos: [0, 300] });
  assert.deepEqual(full.structuredContent, { error: 'plot_full', field: 'count', reason: 'no room on the plot', detail: { keep_out_m: 200 } });
  assert.equal(full.content[0].text, 'plot_full: count: no room on the plot\n{"detail":{"keep_out_m":200}}');
});

test('tools/list types every argument, declares the required ones and shows each action by kind', async (t) => {
  const { client, call, h, ada } = await openServer(t);
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((entry) => [entry.name, entry]));
  for (const { name, inputSchema } of tools) {
    // Some clients refuse a top-level anyOf: every tool takes a plain object.
    assert.equal(inputSchema.type, 'object', name);
    assert.ok(!inputSchema.anyOf && !inputSchema.oneOf && !inputSchema.allOf, name);
    for (const [key, property] of Object.entries(inputSchema.properties ?? {})) {
      assert.ok(property.type || property.anyOf, `${name}.${key} has a type`);
      assert.ok(property.description, `${name}.${key} has a description`);
    }
  }
  const required = (name) => byName[name].inputSchema.required ?? [];
  assert.deepEqual(required('machine_command'), ['id', 'action']);
  assert.deepEqual(required('program_set'), ['id', 'steps']);
  assert.deepEqual(required('market_post'), ['kind']);
  assert.deepEqual(required('site_things'), ['site', 'pos']);
  assert.deepEqual(byName.site_things.inputSchema.properties.pos.items, { type: 'number' });
  // Each command and step kind is shown with its own fields.
  const kinds = (schema) => schema.anyOf.map((variant) => variant.properties.kind.const);
  const action = byName.machine_command.inputSchema.properties.action;
  assert.deepEqual(new Set(kinds(action)), new Set(['deploy', 'go_to', 'dig', 'dump', 'stockpile', 'grade', 'sinter', 'charge', 'discharge', 'transfer', 'build', 'refine']));
  // transfer names what it moves and how much; refine names its recipe and how much to run.
  const shownKind = (schema, kind) => schema.anyOf.find((variant) => variant.properties.kind.const === kind);
  const transferShown = shownKind(action, 'transfer');
  assert.deepEqual(transferShown.required, ['kind', 'to', 'seconds']);
  assert.equal(transferShown.properties.resource.type, 'string');
  assert.equal(transferShown.properties.kg.type, 'number');
  assert.ok(transferShown.properties.resource.description && transferShown.properties.kg.description);
  const refineShown = shownKind(action, 'refine');
  assert.deepEqual(refineShown.required, ['kind', 'recipe']);
  assert.ok(refineShown.properties.recipe.enum.includes('sabatier') && refineShown.properties.recipe.enum.length === 17);
  for (const key of ['recipe', 'batches', 'target_kg']) assert.ok(refineShown.properties[key].description, 'refine.' + key);
  assert.ok(shownKind(byName.program_set.inputSchema.properties.steps.items, 'refine').properties.on, 'a refine step may carry on');
  const dig = action.anyOf.find((variant) => variant.properties.kind.const === 'dig' && variant.properties.from);
  assert.deepEqual(dig.required, ['kind', 'from', 'to']);
  assert.ok(!dig.properties.on_full, 'on_full is for programs only');
  const step = byName.program_set.inputSchema.properties.steps.items;
  assert.ok(['wait', 'load', 'repeat', 'if', 'go_to'].every((kind) => kinds(step).includes(kind)));
  assert.ok(!kinds(step).includes('deploy'));
  assert.ok(step.anyOf.find((variant) => variant.properties.kind.const === 'dig' && variant.properties.from).properties.on_full);
  // market_post says which fields each kind takes.
  assert.deepEqual(byName.market_post.inputSchema.properties.kind.enum, ['sell', 'buy', 'rent', 'loan', 'delivery', 'energy', 'energy_sell']);
  assert.match(byName.market_post.description, /buy: site, design_id, price_J, expires;/);
  assert.match(byName.market_post.inputSchema.properties.bin.description, /\(delivery\)$/);

  // What the handlers accepted before is accepted still: a cursor of null or digits, a record ID as digits,
  // a program and a command. A missing argument is still the handler's to answer, with its own code.
  assert.ok(!(await call('site_balances', { site: 'jezero', after: null })).isError);
  assert.ok(!(await call('site_ledger', { site: 'jezero', after: '0' })).isError);
  assert.equal((await call('gift_accept', { id: '99' })).structuredContent.error, 'not_found');
  assert.equal((await call('site_balances', {})).structuredContent.error, 'bad_site');
  assert.equal((await call('site_things', { site: 'mars', pos: [0, 0] })).structuredContent.error, 'bad_site');
  h.add(make('ada-rover', ada, h.design('pathfinder-rover.json'), { pos: [10, 300] }));
  assert.ok(!(await call('program_set', { id: 'ada-rover', steps: [{ kind: 'wait', seconds: 5 }, { kind: 'go_to', pos: [20, 300], on: { no_path: [{ kind: 'wait', seconds: 2 }] } }] })).isError);
  assert.ok(!(await call('machine_command', { id: 'ada-rover', action: { kind: 'go_to', pos: [12, 300] } })).isError);
  // A wrong type is refused here, naming the argument, where it used to reach the handler as anything.
  assert.deepEqual((await call('machine_command', { id: 'ada-rover', action: [] })).structuredContent,
    { error: 'bad_input', field: 'action', reason: 'expected object, received array' });
  assert.deepEqual((await call('parcel_open', { id: 'p', open: 'yes' })).structuredContent,
    { error: 'bad_input', field: 'open', reason: 'expected boolean, received string' });
  assert.deepEqual((await call('market_post', { kind: 'sell', price_J: '5' })).structuredContent,
    { error: 'bad_input', field: 'price_J', reason: 'expected number, received string' });
});

test('tool descriptions say what the playtest found missing or wrong', async (t) => {
  const { client } = await openServer(t);
  const { tools } = await client.listTools();
  const about = Object.fromEntries(tools.map(({ name, description, inputSchema }) => [name, { description, properties: inputSchema.properties }]));
  // B3: after the window closes, manifest_add answers window_closed; the tool named only ship_landed.
  assert.match(about.manifest_add.description, /after it closes a change answers window_closed, or ship_landed for a ship that has landed/);
  assert.match(about.manifest_remove.description, /window_closed or ship_landed/);
  // D1: which side J counts in market_take, and what credit_mJ_per_J 900 is.
  assert.match(about.market_take.description, /joules that reach the buyer when you fill a power buy order, joules the seller’s source sends when you take a power sell offer/);
  assert.match(about.market_take.description, /credit_mJ_per_J 900 in a reply is the part of the price per joule paid in title/);
  assert.match(about.market_post.properties.J.description, /for energy, joules your bank receives; for energy_sell, joules your source sends/);
  // D10: a signed-in agent's read limit is its account's (server/limits.js), which the guide's limits
  // topic says once. No reading tool may still call it a limit per address.
  for (const name of ['site_things', 'machine_get', 'terrain_scan', 'site_energy', 'market_list', 'balance_get']) {
    assert.doesNotMatch(about[name].description, /per (network )?address/, name);
  }
  assert.match(about.site_energy.properties.owner.description, /"me"/);
  // C8: on_full is for programs only.
  assert.match(about.machine_command.description, /wait, load and on_full are for programs only/);
});

test('a reply is sent once, as JSON text; a refusal keeps its data', async (t) => {
  const { call } = await openServer(t);
  for (const [name, args] of [['site_balances', { site: 'jezero' }], ['machine_get', { id: 'ada-bank' }], ['ships_list', {}], ['market_list', { site: 'jezero', book: 'offers' }]]) {
    const reply = await call(name, args);
    assert.ok(!reply.isError, name);
    assert.equal(reply.structuredContent, undefined, name);
    assert.deepEqual(reply.content.map(({ type }) => type), ['text'], name);
    assert.equal(typeof JSON.parse(reply.content[0].text), 'object', name);
  }
  assert.deepEqual((await call('machine_get', { id: 'nobody' })).structuredContent, { error: 'not_found' });
});

test('tools/list agrees with the handlers on whole joules, floors and cursors, and stays plain for strict clients', async (t) => {
  const { client, call } = await openServer(t);
  const { tools } = await client.listTools();
  const about = Object.fromEntries(tools.map(({ name, inputSchema }) => [name, inputSchema]));
  const post = about.market_post.properties, take = about.market_take.properties;
  for (const [tool, name] of [['market_post', 'J'], ['market_take', 'J'], ['redeem', 'J'], ['market_post', 'max_sols'], ['market_post', 'repay_J'], ['market_take', 'sols']]) {
    const shown = about[tool].properties[name];
    assert.deepEqual([shown.type, shown.minimum], ['integer', 1], tool + '.' + name);
  }
  assert.equal(take.to_fraction.minimum, 0.05);
  assert.ok(post.kind.enum.includes('energy_sell'));
  // No `type` holds a list, and nothing is a $ref: some tool bridges take neither.
  const walk = (node, path) => {
    if (Array.isArray(node)) return node.forEach((child, i) => walk(child, path + '[' + i + ']'));
    if (node === null || typeof node !== 'object') return;
    assert.ok(!Array.isArray(node.type), 'a list of types at ' + path);
    assert.equal(node.$ref, undefined, '$ref at ' + path);
    for (const [key, child] of Object.entries(node)) walk(child, path + '.' + key);
  };
  for (const [name, schema] of Object.entries(about)) walk(schema, name);
  // A last page's `after: null` handed back is the first page again, not a refusal.
  for (const book of ['holdings', 'sockets', 'offers']) {
    const reply = await call('market_list', { site: 'jezero', book, after: null });
    assert.ok(!reply.isError, book + ': ' + reply.content[0].text);
  }
});
