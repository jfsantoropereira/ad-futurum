// Limits that are fair before they are tight: what all callers share is shared
// out, so that one account or one address group cannot use it up for the rest,
// and what is cheap goes on answering when something does run out.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { hashPassword, PASSWORD_WORK } from '../auth.js';
import { makeCapacity, STORAGE } from '../capacity.js';
import { newDesign } from '../design-input.js';
import { EVENT_STREAMS } from '../events.js';
import { callsign, designContent, DESIGN_BYTES, DESIGN_QUOTA, MCP_BATCH, YOUNG_QUOTA } from '../input.js';
import { makeLimits, SIGNUP, wideGroup } from '../limits.js';
import { makePreviews, PICTURE_WAIT_MS } from '../previews.js';
import { makeReadBudget } from '../read-budget.js';
import { openStore } from '../storage.js';
import { fixture, PASSWORD, sampleAdf0 } from './fixture.js';

// A tool reply's JSON: a refusal's data, or the text a reply is sent as.
const data = (reply) => reply.structuredContent ?? JSON.parse(reply.content[0].text);

process.env.ADF_WORLD = 'off';
const box = (name, width = 1) => ({ name, parts: [{ type: 'box', material: 'aluminum', size: [width, 1, 1] }] });
const post = (body, token, ip) => ({ method: 'POST', body, token, ...(ip && { headers: { 'X-Forwarded-For': ip } }) });
const from = (ip, token) => ({ token, headers: { 'X-Forwarded-For': ip } });
const proxied = { env: { ADF_TRUST_PROXY: 'loopback' } };
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const mcpPost = (f, body, token, ip = '198.51.100.7', route = '/mcp') => f.request(route, { method: 'POST', body, token,
  headers: { Accept: 'application/json, text/event-stream', 'X-Forwarded-For': ip } });
const toolCall = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
async function store(t) {
  const f = await fixture(t, { manual: true });
  const dir = path.join(f.dir, 'data');
  await mkdir(dir);
  const opened = openStore(dir, 7);
  t.after(() => { try { opened.close(); } catch { /* closed by the test */ } });
  return { store: opened, dir, f };
}

// 1. Reads ---------------------------------------------------------------------

test('a crowd behind one address browses the factory: reads from the database are not counted a minute', async (t) => {
  // Isolate the request-count limit. The tight-budget case below measures real time.
  const f = await fixture(t, { ...proxied, readBudget: makeReadBudget({ clock: () => 0 }) });
  const carrier = '100.64.7.7';
  const { token, player } = await f.signup('Carrier Phone');
  const { id } = await f.json('/api/designs', post({ design: box('Mine') }, token));
  // A cold factory visit is seven reads (two manifests, four lists, one design). Sixty visits in a few seconds.
  const visit = async () => (await Promise.all([
    '/api/manifest?ship=1', '/api/designs?owner=me&limit=50', '/api/designs?published=1&limit=50', '/api/designs?published=1&limit=100',
    `/api/designs?owner=${player.id}&published=1&limit=100`, '/api/designs/' + id, '/api/manifest?ship=1',
  ].map((route) => f.request(route, from(carrier, token)).then(async (res) => { await res.arrayBuffer(); return res.status; }))));
  const statuses = (await Promise.all(Array.from({ length: 60 }, visit))).flat();
  assert.equal(statuses.length, 420);
  assert.deepEqual([...new Set(statuses)], [200]);
  // A body is not read for a caller with nothing left: the refusal comes before the parsing, and costs the server next to nothing.
  const tight = await fixture(t, { ...proxied, readBudget: makeReadBudget({ limits: { group: { rate_ms: 0, burst_ms: 2 } } }) });
  const big = { ...box('Padded'), parts: Array.from({ length: 300 }, () => ({ type: 'box', material: 'aluminum', size: [1, 1, 1], pos: [0, 0, 0] })) };
  assert.equal((await tight.request('/api/designs/validate', post({ design: big }, undefined, '203.0.113.5'))).status, 200);
  assert.deepEqual(await tight.json('/api/designs/validate', post({ design: big }, undefined, '203.0.113.5'), 429), { error: 'read_budget' });
  assert.deepEqual(await tight.json('/api/designs/validate', post({ design: 'x'.repeat(200000) }, undefined, '203.0.113.5'), 429), { error: 'read_budget' });
  assert.equal((await tight.request('/api/designs/validate', post({ design: big }, undefined, '203.0.113.6'))).status, 200);
});

test('MCP batches are bounded and the header and link share the per-message rate limit', async (t) => {
  const f = await fixture(t, proxied);
  const { token } = await f.signup('Batch Agent');
  const { secret } = await f.json('/api/auth/keys', post({}, token), 201);
  const { id } = await f.json('/api/designs', post({ design: box('Batch Box') }, token));
  const batch = (n) => Array.from({ length: n }, (_, i) => toolCall(i, 'design_get', { id }));
  const big = await mcpPost(f, batch(100), secret);
  assert.equal(big.status, 400);
  assert.deepEqual((await big.json()).error, { code: -32600, message: 'batch_too_large', data: { max: MCP_BATCH } });
  // 90 calls a minute for an account, however they are packed: eleven batches of eight pass, the twelfth does not.
  for (let i = 0; i < 11; i++) {
    const res = await mcpPost(f, batch(MCP_BATCH), secret);
    assert.equal(res.status, 200);
    await res.arrayBuffer();
  }
  const refused = await mcpPost(f, batch(MCP_BATCH), undefined, undefined, `/mcp/${secret}`);
  assert.equal(refused.status, 200);
  assert.ok(Number(refused.headers.get('retry-after')) >= 1);
  const replies = await refused.json();
  assert.equal(replies.length, MCP_BATCH);
  for (const [i, reply] of replies.entries()) {
    assert.equal(reply.id, i);
    assert.equal(reply.result.isError, true);
    assert.equal(data(reply.result).error, 'rate_limit');
    assert.ok(data(reply.result).retry_after_s >= 1);
    assert.match(reply.result.content[0].text, /^rate_limit: retry after \d+ s/);
  }
  // The same through the SDK: a tool error the agent can read, where there was "HTTP 429".
  const client = new Client({ name: 'limit-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(f.url() + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + secret, 'X-Forwarded-For': '198.51.100.8' } },
  })).catch(() => {});
  t.after(() => client.close());
  const result = await client.callTool({ name: 'design_get', arguments: { id } });
  assert.equal(result.isError, true);
  assert.equal(data(result).error, 'rate_limit');
  // Everyone else's reads are untouched by all of it.
  assert.equal((await f.request('/api/designs?published=1&limit=50', from('192.0.2.1'))).status, 200);
});

// 2. Pictures ------------------------------------------------------------------

test('renders are queued fairly between accounts, visitors share one turn, and nobody is refused for asking', async (t) => {
  const f = await fixture(t, { manual: true });
  const order = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const previews = makePreviews(f.dir, () => 'http://unused', {
    limits: { parallel: 1, each: 4, accounts: 6, visitors: 30, retry_s: 2 },
    draw: async (id) => { await gate; order.push(id); return png; },
  });
  t.after(() => { release(); return previews.close(); });
  const ask = (who, id, wait_ms = 0, anonymous = false) =>
    previews.get(id, { view: 'iso', w: 640, h: 480 }, '{}', { who, anonymous, wait_ms });
  const id = (n) => n.toString(16).padStart(12, '0');
  // Four accounts ask for all they can; then an honest one asks for two, and visitors from 30 addresses for one each.
  const pending = [];
  for (let k = 0; k < 4; k++) for (let i = 0; i < 6; i++) pending.push(await ask('player:drain' + k, id(k * 16 + i)));
  for (const result of pending) assert.deepEqual(result, { pending: true, retry_after_s: 2 }, 'asking is never refused');
  for (let v = 0; v < 30; v++) await ask('ip:203.0.113.' + v, id(0x900 + v), 0, true);
  // Every visitors' line is taken: one more address is queued all the same, in the place of the address that
  // has gone longest without asking, and an account still gets its line.
  assert.deepEqual(await ask('ip:203.0.113.99', id(0xa00), 0, true), { pending: true, retry_after_s: 2 });
  assert.equal(previews.stats().evicted, 1);
  const honest = [ask('player:honest', id(0x500), 5000), ask('player:honest', id(0x501), 5000)];
  // A line keeps its newest four: the oldest of each drainer fell out (one of the first's is already being drawn),
  // and are simply asked for again later. With the visitor whose line was taken, eight pictures left the queue.
  assert.equal(previews.stats().dropped, 8);
  release();
  assert.deepEqual(await Promise.all(honest), [{ png }, { png }]);
  // The honest account's two pictures came within two turns of the table: at most 2 x (4 accounts + visitors + itself).
  assert.ok(order.indexOf(id(0x501)) <= 12, 'honest pictures at ' + order.indexOf(id(0x500)) + ' and ' + order.indexOf(id(0x501)));
  // Thirty addresses without an account had one turn in six between them, not thirty.
  assert.equal(order.slice(0, 13).filter((done) => parseInt(done, 16) >= 0x900).length, 2);
  // Asked for again, a picture that is drawn comes from the cache; one that fell out is drawn now.
  assert.deepEqual(await ask('player:honest', id(0x500)), { png });
  assert.deepEqual(await ask('player:drain1', id(16), 5000), { png });
  await previews.close();
});

test('turns go by address group and then by account; a picture that leaves the queue says so and is queued when asked again', async (t) => {
  const f = await fixture(t, { manual: true });
  const order = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const previews = makePreviews(f.dir, () => 'http://unused', {
    limits: { parallel: 1, each: 2, accounts: 40, visitors: 4, retry_s: 2 },
    draw: async (id) => { await gate; order.push(id); return png; },
  });
  t.after(() => { release(); return previews.close(); });
  const ask = (who, group, id, wait_ms = 0) => previews.get(id, { view: 'iso', w: 640, h: 480 }, '{}', { who, group, anonymous: false, wait_ms });
  const id = (n) => n.toString(16).padStart(12, '0');
  // Thirty accounts made at one address keep their lines full. They are one group: one turn between them.
  for (let a = 0; a < 30; a++) for (let i = 0; i < 2; i++) await ask('player:crowd' + a, '203.0.113.9', id(a * 16 + i));
  const honest = [ask('player:honest', '198.51.100.1', id(0x900), 5000), ask('player:honest', '198.51.100.1', id(0x901), 5000)];
  // A picture pushed out of its own caller's line by newer asks is not in the queue: its waiter is told so, at once.
  const waiting = ask('player:keen', '198.51.100.2', id(0xa00), 5000);
  await ask('player:keen', '198.51.100.2', id(0xa01));
  await ask('player:keen', '198.51.100.2', id(0xa02));
  assert.deepEqual(await waiting, { dropped: true, retry_after_s: 2 });
  // The line table is full at 40. Eight more accounts each get a line, in the place of the crowd's most idle
  // lines (the group that holds the most), never of the honest account's.
  for (let a = 0; a < 16; a++) assert.deepEqual(await ask('player:late' + a, '192.0.2.' + a, id(0xb00 + a)), { pending: true, retry_after_s: 2 });
  const { lines, evicted, groups } = previews.stats();
  assert.deepEqual([lines, evicted, groups], [40, 8, 19]);
  release();
  assert.deepEqual(await Promise.all(honest), [{ png }, { png }]);
  // The honest account's two pictures came within two rounds of the groups (19), not of the accounts.
  assert.ok(order.indexOf(id(0x901)) < 40, 'the honest pictures were drawn at ' + order.indexOf(id(0x900)) + ' and ' + order.indexOf(id(0x901)));
  // Asked for again, the picture that fell out is queued and drawn; so is one whose line was taken.
  assert.deepEqual(await ask('player:keen', '198.51.100.2', id(0xa00), 5000), { png });
  assert.deepEqual(await ask('player:crowd0', '203.0.113.9', id(0), 5000), { png });
  await previews.close();

  // When no group holds more than one line, each has only what a newcomer asks for: a line is taken only once
  // nobody has asked for it in a while. Until then the newcomer is told the truth, and gets in when it asks again.
  let open;
  const shut = new Promise((resolve) => { open = resolve; });
  const even = makePreviews(path.join(f.dir, 'even'), () => 'http://unused', {
    limits: { parallel: 1, each: 2, accounts: 3, visitors: 2, retry_s: 2, idle_s: 0.2 }, draw: async () => { await shut; return png; },
  });
  t.after(() => { open(); return even.close(); });
  const one = (who, n, anonymous = false) => even.get(id(n), { view: 'iso', w: 640, h: 480 }, '{}', { who, group: who, anonymous, wait_ms: 0 });
  for (let a = 0; a < 4; a++) await one('player:own' + a, 0xc00 + a);     // the first is being drawn; three lines wait
  assert.deepEqual(await one('player:new', 0xd00), { dropped: true, retry_after_s: 10 });
  for (const who of ['ip:192.0.2.1', 'ip:192.0.2.2']) assert.deepEqual(await one(who, 0xe00, true), { pending: true, retry_after_s: 2 });
  assert.deepEqual(await one('ip:192.0.2.3', 0xe01, true), { dropped: true, retry_after_s: 10 });
  assert.deepEqual(await one('ip:192.0.2.3', 0xe00, true), { pending: true, retry_after_s: 2 }, 'a picture someone else has queued is queued');
  assert.equal(even.stats().refused, 3);
  await pause(250);
  await one('player:own2', 0xc02);                                        // still asking: its line is not the one to go
  assert.deepEqual(await one('player:new', 0xd00), { pending: true, retry_after_s: 2 });
  assert.deepEqual([even.stats().evicted, even.stats().lines], [1, 5]);
  assert.deepEqual(await one('player:own2', 0xc02), { pending: true, retry_after_s: 2 });
  open();
  await even.close();
});

test('a failed render fails nobody but the one who waits for it', async (t) => {
  const f = await fixture(t, { manual: true });
  const previews = makePreviews(f.dir, () => 'http://unused', { draw: async (id) => {
    if (id.startsWith('bad')) throw Object.assign(new Error('Preview render unavailable'), { status: 503 });
    return png;
  } });
  t.after(() => previews.close());
  const options = { view: 'iso', w: 640, h: 480 };
  await assert.rejects(previews.get('bad000000000', options, '{}', { who: 'player:a', anonymous: false, wait_ms: 2000 }), /unavailable/);
  assert.deepEqual(await previews.get('bad000000001', options, '{}', { who: 'player:a', anonymous: false }), { pending: true, retry_after_s: 2 });
  await pause(20);
  assert.deepEqual(await previews.get('00d000000000', options, '{}', { who: 'player:a', anonymous: false, wait_ms: 2000 }), { png });
  await previews.close();
});

test('an agent saving back to back keeps every save and every picture; a slow picture answers politely and then appears', { timeout: 60000 }, async (t) => {
  let hold = null;
  const f = await fixture(t, { ...proxied, preview: { draw: async () => { await pause(5); await hold; return png; } } });
  const { token } = await f.signup('Fast Agent');
  const { secret } = await f.json('/api/auth/keys', post({}, token), 201);
  const client = new Client({ name: 'agent-loop', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(f.url() + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + secret, 'X-Forwarded-For': '198.51.100.31' } },
  }));
  t.after(() => client.close());
  // Four other accounts ask for pictures as fast as they are let, all the while.
  const drainers = await Promise.all([0, 1, 2, 3].map(async (k) => {
    const account = await f.signup('Drainer ' + k);
    const { id } = await f.json('/api/designs', post({ design: box('Drain ' + k, 2 + k) }, account.token));
    return { token: account.token, id, ip: '203.0.113.' + k };
  }));
  let draining = true;
  const drain = Promise.all(drainers.map(async ({ token: theirs, id, ip }) => {
    for (let i = 0; draining && i < 40; i++) {
      const res = await f.request(`/api/designs/${id}/preview.png?view=${['iso', 'front', 'side', 'top', 'back'][i % 5]}&w=${[320, 640, 960][i % 3]}`, from(ip, theirs));
      await res.arrayBuffer();
      assert.ok([200, 202].includes(res.status), 'drainer got ' + res.status);
    }
  }));
  for (let i = 0; i < 25; i++) {
    const saved = await client.callTool({ name: 'design_save', arguments: { design: box('Iterating', 1 + i / 100) } });
    assert.ok(!saved.isError, saved.content[0].text);
    assert.equal(saved.content.filter(({ type }) => type === 'image').length, 2, 'save ' + i + ': ' + saved.content.map((c) => c.text ?? '<image>').join(' | '));
    assert.deepEqual(data(saved).previews, { iso: 'included', side: 'included' });
  }
  draining = false;
  await drain;
  // A picture that takes longer than the request will wait: 202 and Retry-After, then the picture at the same address.
  let finish;
  hold = new Promise((resolve) => { finish = resolve; });
  const waits = { ...PICTURE_WAIT_MS };
  Object.assign(PICTURE_WAIT_MS, { http: 40, save: 40, tool: 40 });
  t.after(() => { Object.assign(PICTURE_WAIT_MS, waits); finish(); });
  const { id } = await f.json('/api/designs', post({ design: box('Slow One', 9) }, token));
  const route = `/api/designs/${id}/preview.png?view=top`;
  for (let i = 0; i < 3; i++) {
    const res = await f.request(route, from('198.51.100.31', token));
    assert.equal(res.status, 202);
    assert.equal(res.headers.get('retry-after'), '2');
    assert.deepEqual(await res.json(), { status: 'rendering', retry_after_s: 2 });
  }
  const tool = await client.callTool({ name: 'design_save', arguments: { design: box('Slow Two', 9.5) } });
  assert.ok(!tool.isError, 'a save is a save whatever its pictures are doing');
  assert.deepEqual(data(tool).previews, { iso: 'rendering', side: 'rendering' });
  assert.match(tool.content[1].text, /^iso picture is still being drawn: call design_preview/);
  const asked = await client.callTool({ name: 'design_preview', arguments: { id: data(tool).id, view: 'iso' } });
  assert.deepEqual([asked.isError, data(asked)], [true, { error: 'preview_rendering', retry_after_s: 2 }]);
  finish();
  Object.assign(PICTURE_WAIT_MS, waits);
  const res = await f.request(route, from('198.51.100.31', token));
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), png);
  const now = await client.callTool({ name: 'design_preview', arguments: { id: data(tool).id, view: 'iso' } });
  assert.equal(now.content[0].type, 'image');
});

test('over HTTP and MCP a picture that left the queue is called not queued, never rendering, and the next ask queues it', { timeout: 60000 }, async (t) => {
  let finish;
  const hold = new Promise((resolve) => { finish = resolve; });
  const f = await fixture(t, { ...proxied, preview: { draw: async () => { await hold; return png; } } });
  const waits = { ...PICTURE_WAIT_MS };
  Object.assign(PICTURE_WAIT_MS, { http: 1500, save: 200, tool: 50 });
  // (Released whatever happens: the server cannot close while a picture is held.)
  try {
  const { token } = await f.signup('Keen Agent');
  const { secret } = await f.json('/api/auth/keys', post({}, token), 201);
  const { id } = await f.json('/api/designs', post({ design: box('Many Views', 3) }, token));
  const ip = '198.51.100.61';
  const ask = (view, w) => f.request(`/api/designs/${id}/preview.png?view=${view}&w=${w}`, from(ip, token)).then(async (res) => [res.status, await res.json()]);
  // Two pictures are being drawn (and held). The third waits in the line; nine more asks push it out of the line's eight.
  const drawing = [ask('iso', 320), ask('iso', 640)];
  await pause(100);
  const pushed = ask('iso', 960);
  await pause(100);
  const later = ['front', 'side', 'top'].flatMap((view) => [320, 640, 960].map((w) => ask(view, w)));
  assert.deepEqual(await pushed, [202, { status: 'not_queued', retry_after_s: 2 }]);
  for (const answer of await Promise.all([...drawing, ...later.slice(1)])) assert.deepEqual(answer, [202, { status: 'rendering', retry_after_s: 2 }]);
  assert.deepEqual(await later[0], [202, { status: 'not_queued', retry_after_s: 2 }], 'the ninth ask pushed the first of them out in its turn');
  // The agent is told the same, with its own code; and asking again queues the picture, which is then drawn.
  const tool = await (await mcpPost(f, toolCall(1, 'design_preview', { id, view: 'back', w: 320 }), secret, ip)).json();
  assert.deepEqual(data(tool.result), { error: 'preview_rendering', retry_after_s: 2 });
  PICTURE_WAIT_MS.tool = 1500;   // long enough to be pushed out while it waits
  const pushedOut = mcpPost(f, toolCall(2, 'design_preview', { id, view: 'iso', w: 960 }), secret, ip).then((res) => res.json());
  await pause(100);
  const other = await f.json('/api/designs', post({ design: box('More Views', 4) }, token));
  for (const view of ['iso', 'front', 'side']) for (const w of [320, 640, 960]) f.request(`/api/designs/${other.id}/preview.png?view=${view}&w=${w}`, from(ip, token)).then((res) => res.arrayBuffer());
  const told = (await pushedOut).result;
  assert.deepEqual([told.isError, data(told)], [true, { error: 'preview_not_queued', retry_after_s: 2 }]);
  assert.match(told.content[0].text, /^preview_not_queued: retry after 2 s\. .*Call design_preview again/);
  finish();
  Object.assign(PICTURE_WAIT_MS, waits);
  const again = await (await mcpPost(f, toolCall(3, 'design_preview', { id, view: 'iso', w: 960 }), secret, ip)).json();
  assert.equal(again.result.content[0].type, 'image');
  assert.equal((await f.request(`/api/designs/${id}/preview.png?view=front&w=320`, from(ip, token))).status, 200);
  } finally {
    Object.assign(PICTURE_WAIT_MS, waits);
    finish();
  }
});

test('a write over MCP is not refused because the caller\'s reads are spent; the reads beside it still are', { timeout: 60000 }, async (t) => {
  const f = await fixture(t, { ...proxied, preview: { draw: async () => png }, readBudget: makeReadBudget({ limits: { group: { rate_ms: 0, burst_ms: 4 } } }) });
  const ip = '198.51.100.40';
  const { token } = await f.signup('Busy Agent');
  const { secret } = await f.json('/api/auth/keys', post({}, token), 201);
  const { id } = await f.json('/api/designs', post({ design: box('Kept', 2) }, token, ip));
  // The agent's account, and someone else at its address, read until each has no read budget left (it never refills in this test).
  const big = { ...box('Padded'), parts: Array.from({ length: 300 }, () => ({ type: 'box', material: 'aluminum', size: [1, 1, 1], pos: [0, 0, 0] })) };
  for (const reader of [token, undefined]) {
    let status = 200;
    for (let i = 0; status === 200 && i < 50; i++) status = (await f.request('/api/designs/validate', post({ design: big }, reader, ip))).status;
    assert.equal(status, 429);
  }
  // A POST that only reads is refused whole, as before, as tool errors with the code.
  const reads = await (await mcpPost(f, [toolCall(1, 'design_get', { id }), toolCall(2, 'design_list', {})], secret, ip)).json();
  assert.deepEqual(reads.map(({ result }) => data(result).error), ['read_budget', 'read_budget']);
  // A save is let in, saved, and answered with its pictures. A read beside it in the same POST is refused alone.
  const mixed = await (await mcpPost(f, [toolCall(1, 'design_get', { id }), toolCall(2, 'design_save', { design: box('Saved Anyway', 3) })], undefined, ip, `/mcp/${secret}`)).json();
  const [read, save] = [1, 2].map((call) => mixed.find((reply) => reply.id === call).result);
  assert.deepEqual([read.isError, data(read).error], [true, 'read_budget']);
  assert.ok(!save.isError, save.content[0].text);
  assert.deepEqual(data(save).previews, { iso: 'included', side: 'included' });
  // So are a publish, an unpublish, cargo, and the delete that makes room.
  for (const [name, args] of [['design_publish', { id }], ['design_unpublish', { id }], ['manifest_add', { design_id: id }], ['manifest_remove', { design_id: id }],
    ['site_choose', { site: 'korolev' }], ['design_delete', { id: data(save).id }]]) {
    const { result } = await (await mcpPost(f, toolCall(1, name, args), secret, ip)).json();
    assert.ok(!result.isError, name + ': ' + result.content[0].text);
  }
  // Without a key there is no write to let in: the POST is refused as a read.
  const anonymous = await (await mcpPost(f, toolCall(1, 'design_save', { design: box('No Key', 3) }), undefined, ip)).json();
  assert.equal(data(anonymous.result).error, 'read_budget');
  // Over HTTP a write never met the read budget, and still does not.
  await f.json('/api/designs', post({ design: box('By Hand', 4) }, token, ip));
  await f.json('/api/designs/' + id, from(ip, token), 429);
});

// 3. Sign-up --------------------------------------------------------------------

test('a sign-up place is counted when an account is made, and refused attempts cost nobody anything', async (t) => {
  let time = 0;
  const rate = makeLimits(() => time);
  // Held places count while held, so a burst cannot overshoot; released, they are as if never taken.
  const held = Array.from({ length: SIGNUP.first }, () => rate.signupPlace({ ip: '2001:db8:77:100::1' }));
  for (const place of held) place.release();
  for (const place of held) place.release();
  // One IPv6 /48 is one group whatever /56 or /64 it comes from: on a quiet hour it makes what one address could before.
  let made = 0;
  for (let i = 0; i < 4000; i++) {
    try { rate.signupPlace({ ip: `2001:db8:77:${(i % 256 << 8).toString(16)}::${i + 1}` }).commit(); made++; } catch (error) { assert.equal(error.message, 'signup_full'); }
  }
  assert.equal(made, SIGNUP.quiet);
  assert.equal(wideGroup('2001:db8:77:ff00::1'), '2001:db8:77::/48');
  // The hour is not closed: newcomers get their first five, and more while the regular pool lasts.
  for (const ip of ['198.51.100.7', '2001:db8:9999::1', '203.0.113.50', '2a02:1234:5678:9a00::1']) {
    for (let i = 0; i < SIGNUP.first; i++) rate.signupPlace({ ip }).commit();
  }
  // Once half the regular pool is used no group goes past the busy share.
  const carrier = { ip: '100.64.9.9' };
  for (let i = 0; i < SIGNUP.busy; i++) rate.signupPlace(carrier).commit();
  assert.throws(() => rate.signupPlace(carrier), { message: 'signup_full' });
  assert.equal(rate.refused().signup_full > 0, true);

  const f = await fixture(t, proxied);
  await f.signup('Taken Name');
  const db = () => new DatabaseSync(path.join(f.dir, 'data', 'adf.db'), { readOnly: true });
  // Refused attempts (name in use, reserved, short password) do no password work and take no place.
  const started = performance.now();
  for (let i = 0; i < 24; i++) {
    const taken = i % 6 === 0;
    const res = await f.json('/api/auth/signup', post({ name: taken ? 'Taken Name' : 'Founder', password: PASSWORD }, undefined, '100.64.9.10'), 409);
    assert.equal(res.error, taken ? 'name_taken' : 'name_reserved');
  }
  assert.ok(performance.now() - started < 1500, 'no password was hashed for a refused name');
  // Eight phones behind one carrier address at the same moment all get their accounts.
  const rush = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    f.request('/api/auth/signup', post({ name: 'Rush ' + i, password: PASSWORD }, undefined, '100.64.9.11')).then((res) => res.status)));
  assert.deepEqual(rush, Array(8).fill(201));
  const check = db();
  try { assert.equal(check.prepare("SELECT count(*) n FROM players WHERE name LIKE 'Rush %'").get().n, 8); }
  finally { check.close(); }
});

test('password work is shared out: one address group cannot fill the queue', async () => {
  const quick = { N: 2 ** 10, r: 8, p: 1, len: 32 };
  const flood = Array.from({ length: PASSWORD_WORK.per_group + 12 }, () => hashPassword('a password', quick, '203.0.113.9').then(() => 'ok', (error) => error.status + ' ' + error.message));
  const other = hashPassword('a password', quick, '198.51.100.1');
  const results = await Promise.all(flood);
  assert.equal(results.filter((r) => r === 'ok').length, PASSWORD_WORK.per_group);
  assert.equal(results.filter((r) => r === '429 rate_limit').length, 12);
  assert.match(await other, /scrypt/);
  // And the group has its places back once its work is done.
  assert.match(await hashPassword('a password', quick, '203.0.113.9'), /scrypt/);
});

// 4. Callsigns ------------------------------------------------------------------

test('callsigns: ordinary names pass, impersonations are reserved with their own code, old names keep working', async (t) => {
  const ordinary = ['Space Cadet', 'Deep Space', 'Spacey', 'Leon', 'Elton', 'Melon', 'Armin', 'Amin', 'Admir', 'Stuff', 'Staff Sgt', 'Eon',
    'Ellen', 'Marsha', 'Rounder', 'Stan', 'Elan Vital', 'Space', 'Spacer', 'Steff', 'Admit', 'xFounderx', 'Founders', 'Support Crew',
    'System Shock', 'Elon Gold', 'Team Rocket', 'Dev Patel', 'Dev', 'Mars Operator', 'R2D2', 'Pilot 7', 'Apollo 11', 'bia', 'Prime', 'test'];
  const reserved = ['F0UNDER', 'Founder_', 'The Founder', 'Fo under', 'Adm1n', 'A-D-M-1-N', 'Admin1', 'SpaceX Official', 'SpaceX2026', 'Space X',
    'Elon Musk', 'Elon', 'Moderator', 'Support', 'System', 'Staff', 'Official', '0fficial', 'NASA', 'N4S4', 'AdFuturum', 'Ad Futurum',
    'Official Staff', 'The Mod Team', 'Admin Bob', 'Root', 'Support 1', 'Staff 2', 'Operator 7', 'Dev Team', 'Real Dev'];
  for (const name of ordinary) assert.equal(callsign(name), name);
  for (const name of reserved) assert.throws(() => callsign(name), { status: 409, message: 'name_reserved' }, name);

  // A name made before the word was reserved signs in as before; a new one like it is refused, and not as "taken".
  const f = await fixture(t, { manual: true });
  const dir = path.join(f.dir, 'data');
  await mkdir(dir);
  const before = openStore(dir, 7);
  const record = await hashPassword(PASSWORD);
  try { before.transaction(() => before.createAccount({ name: 'Moderator', password: record, via: 'password', now: Date.now() })); }
  finally { before.close(); }
  await f.start();
  assert.equal((await f.json('/api/auth/signin', post({ name: 'moderator', password: PASSWORD }))).player.name, 'Moderator');
  assert.deepEqual(await f.json('/api/auth/signup', post({ name: 'Support', password: PASSWORD }), 409), { error: 'name_reserved' });
  assert.deepEqual(await f.json('/api/auth/signup', post({ name: 'moderator', password: PASSWORD }), 409), { error: 'name_reserved' });
  assert.equal((await f.signup('Space Cadet')).player.name, 'Space Cadet');
  assert.deepEqual(await f.json('/api/auth/signup', post({ name: 'space  cadet', password: PASSWORD }), 409), { error: 'name_taken' });
});

// 5. Retired and withdrawn designs ------------------------------------------------

test('a retired founder design resolves by id and is not loaded anew; a withdrawn design is not public', async (t) => {
  const { store: s, dir } = await store(t);
  const founder = s.ensureFounder();
  const holder = s.createPlayer('Old Holder'), stranger = s.createPlayer('New Stranger'), author = s.createPlayer('Author');
  const seed = (design) => s.transaction(() => s.seedDesign('rover.json', founder.id, newDesign(design)));
  const first = newDesign(box('Founder Rover'));
  seed(box('Founder Rover'));
  s.setCargo(s.ship(holder.id, 1).id, first.id, -1, 2);
  // The file changes: the old design is retired, the new one listed.
  seed(box('Founder Rover', 1.5));
  s.transaction(() => s.retireStaleSeeds(founder.id, ['rover.json']));
  const current = newDesign(box('Founder Rover', 1.5));
  assert.deepEqual(s.designs({ owner: founder.id, limit: 50 }).map(({ id }) => id), [current.id]);
  assert.equal(s.design(first.id).id, first.id, 'an old link still opens it');
  assert.equal(s.design(first.id, holder.id).owner_name, 'FOUNDER');
  assert.equal(s.loadable(first.id, holder.id), true, 'the ship that holds it may add and remove copies');
  assert.equal(s.loadable(first.id, stranger.id), false, 'nobody loads it anew');
  assert.equal(s.loadable(current.id, stranger.id), true);

  // A player's design, published, loaded by another, then deleted the way the code before this release did it
  // (the row goes inactive and keeps its published mark while a ship still holds the design).
  const theirs = newDesign(box('Withdrawn', 3));
  s.transaction(() => s.putDesign(author.id, theirs, true));
  s.setCargo(s.ship(holder.id, 1).id, theirs.id, -1, 1);
  assert.equal(s.design(theirs.id).id, theirs.id);
  s.close();
  const raw = new DatabaseSync(path.join(dir, 'adf.db'));
  raw.prepare('UPDATE design_owners SET active = 0 WHERE owner_id = ? AND design_id = ?').run(author.id, theirs.id);
  assert.equal(raw.prepare('SELECT published FROM design_owners WHERE design_id = ?').get(theirs.id).published, 1);
  raw.close();
  const again = openStore(dir, 7);
  try {
    assert.equal(again.design(theirs.id), undefined, 'not public');
    assert.equal(again.design(theirs.id, stranger.id), undefined);
    assert.equal(again.loadable(theirs.id, stranger.id), false);
    assert.equal(again.loadable(theirs.id, holder.id), true, 'cargo that holds it keeps it');
    assert.ok(again.designSummary(theirs.id), 'and it still packs');
    assert.equal(again.design(theirs.id, author.id).id, theirs.id, 'its author can still read it');
    // A founder design a player also saved and then deleted does not turn into the player's public design.
    const copy = newDesign(box('Founder Rover'));
    again.transaction(() => again.putDesign(author.id, copy, true));
    again.transaction(() => again.changeDesign(author.id, copy.id, 'delete'));
    assert.equal(again.design(first.id).owner_name, 'FOUNDER');
  } finally { again.close(); }
});

// 7. Storage --------------------------------------------------------------------

test('the design store has a ceiling, the disk a floor, an address group a day\'s share, and a new account a smaller quota', async (t) => {
  const { store: s } = await store(t);
  const scan = () => s.transaction(() => s.designBytes());
  const save = (owner, design) => s.transaction(() => s.saveDesign(owner.id, newDesign(design)));
  const young = s.createPlayer('First Day');
  const old = s.transaction(() => s.createAccount({ name: 'Old Hand', via: 'password', now: Date.now() - 8 * YOUNG_QUOTA.age_ms }));
  assert.deepEqual(s.designQuota(young.id), YOUNG_QUOTA);
  assert.deepEqual(s.designQuota(old.id), DESIGN_QUOTA);
  for (let i = 0; i < YOUNG_QUOTA.count; i++) save(young, box('Design ' + i, 1 + i / 1000));
  assert.throws(() => save(young, box('One more')), { status: 409, message: 'design_quota' });
  save(young, box('Design 0', 7));                               // replacing is always allowed
  for (let i = 0; i < YOUNG_QUOTA.count + 5; i++) save(old, box('Old ' + i, 2 + i / 1000));

  // The running total is exact: the same as adding up every row, after saves, replacements, refusals and deletes.
  const added = () => {
    const usage = (id) => s.designUsage(id).bytes;
    return usage(young.id) + usage(old.id) + usage(s.ensureFounder().id);
  };
  s.transaction(() => { s.changeDesign(old.id, newDesign(box('Old 3', 2.003)).id, 'delete'); s.pruneDesigns(newDesign(box('Old 3', 2.003)).id); });
  assert.equal(scan(), added());
  assert.ok(scan() > 0);

  let free = 1000 * 1024 ** 3, time = Date.UTC(2026, 10, 27, 12);
  const logs = [], notes = [];
  const capacity = (env = {}) => makeCapacity({ dataDir: '/', store: s, env, now: () => time, log: (...args) => logs.push(args.join(' ')),
    note: (code) => notes.push(code), statfs: () => ({ bavail: free / 4096, blocks: 2000 * 1024 ** 3 / 4096, bsize: 4096 }) });
  const req = { ip: '2001:db8:5:100::1' }, neighbour = { ip: '2001:db8:5:ff00::9' }, other = { ip: '192.0.2.1' };
  let room = capacity();
  room.requireDisk();
  assert.deepEqual(logs, []);
  assert.equal(room.status().disk_floor_bytes, STORAGE.disk_floor_bytes);
  // The disk: a line in the log under twice the floor, a refusal under it, for saves and sign-ups alike.
  free = 80 * 1024 ** 3; time += 6000;
  room.requireDisk();
  assert.match(logs.at(-1), /MiB free on the data disk/);
  free = 40 * 1024 ** 3; time += 6000;
  assert.throws(() => room.requireDisk(), { status: 507, message: 'storage_full' });
  assert.equal(logs.length, 1, 'one line an hour');
  free = 1000 * 1024 ** 3; time += 6000;
  // One address group's day: 32 MiB of new designs, for the whole /48; the next group is not held back.
  const grow = [{ id: 'aaaaaaaaaaaa', bytes: 1000 }], same = [{ id: 'bbbbbbbbbbbb', bytes: 500 }, { id: 'cccccccccccc', bytes: -500 }];
  room.changed(req, [{ id: 'dddddddddddd', bytes: STORAGE.group_day_bytes - 1 }]);
  room.allow(neighbour, grow);
  room.changed(neighbour, [{ id: 'eeeeeeeeeeee', bytes: 1 }]);
  assert.throws(() => room.allow(req, grow), (error) => error.status === 429 && error.message === 'storage_rate' && error.retryAfter === 12 * 3600 - 18);
  room.allow(other, grow);
  // The share bounds growth: a save that adds nothing passes when the day is spent, and so does one that shrinks.
  room.allow(req, same);
  room.allow(req, [{ id: 'cccccccccccc', bytes: -500 }]);
  room.allow(req, []);
  // What is freed is given back to the group that was counted for it, whoever frees it and from wherever.
  room.changed(other, [{ id: 'eeeeeeeeeeee', bytes: -1 }]);
  room.allow(req, grow);
  room.changed(req, [{ id: 'ffffffffffff', bytes: 1 }]);
  assert.throws(() => room.allow(neighbour, grow), { message: 'storage_rate' });
  time += 12 * 3600 * 1000;
  room.allow(req, grow);
  // A new day: yesterday's bytes freed and as many saved again add nothing, in either order.
  room.changed(other, [{ id: 'dddddddddddd', bytes: -(STORAGE.group_day_bytes - 1) }]);
  room.changed(req, [{ id: '999999999999', bytes: STORAGE.group_day_bytes - 1 }]);
  room.allow(req, grow);
  assert.ok(notes.includes('storage_rate'));

  // The ceiling: a save that would grow the store past it is rolled back whole; one that replaces within it is not.
  const total = scan();
  room = capacity({ ADF_DESIGN_STORE_MB: String((total + 200) / 1048576) });
  assert.match(logs.at(-1), /designs hold \d+ MiB of \d+ MiB allowed/);
  assert.throws(() => save(old, box('Too Much', 99)), { status: 507, message: 'storage_full' });
  assert.equal(scan(), total);
  assert.equal(s.ownedDesign(old.id, newDesign(box('Too Much', 99)).id), undefined);
  s.transaction(() => { s.changeDesign(old.id, newDesign(box('Old 4', 2.004)).id, 'delete'); s.pruneDesigns(newDesign(box('Old 4', 2.004)).id); });
  const tinted = (color) => ({ name: 'Fits Again', parts: [{ type: 'box', material: 'aluminum', size: [98, 1, 1], ...(color && { color }) }] });
  save(old, tinted('#667788'));
  // At the ceiling exactly, what does not grow the store still works: the same design again, a replacement of the
  // same size, a smaller one, and a delete. Only growth is refused.
  let held = scan();
  room = capacity({ ADF_DESIGN_STORE_MB: String(held / 1048576) });
  assert.equal(Math.round(room.status().design_bytes_max), held);
  save(old, tinted('#667788'));
  save(old, tinted('#778899'));
  assert.equal(scan(), held, 'a replacement of the same size');
  save(old, tinted());
  assert.ok(scan() < held, 'a smaller replacement');
  s.transaction(() => { s.changeDesign(old.id, newDesign(box('Old 5', 2.005)).id, 'delete'); s.pruneDesigns(newDesign(box('Old 5', 2.005)).id); });
  // With the store far over its ceiling (the owner lowered it), the same holds.
  room = capacity({ ADF_DESIGN_STORE_MB: '0' });
  held = scan();
  save(old, tinted());
  assert.throws(() => save(old, box('One More', 96)), { status: 507, message: 'storage_full' });
  s.transaction(() => { s.changeDesign(old.id, newDesign(box('Old 6', 2.006)).id, 'delete'); s.pruneDesigns(newDesign(box('Old 6', 2.006)).id); });
  assert.ok(scan() < held);
  assert.ok(notes.includes('storage_full') && notes.includes('storage_rate'));

  // The last quarter of the ceiling is kept for accounts older than a week: a newer account stops at three
  // quarters of it, an older one goes on to the ceiling.
  const week = s.transaction(() => s.createAccount({ name: 'Five Days', via: 'password', now: Date.now() - 5 * 86400000 }));
  held = scan();
  room = capacity({ ADF_DESIGN_STORE_MB: String((held + 4000) / 0.75 / 1048576) });
  const { design_bytes_max: ceiling, design_bytes_max_new_accounts: forNew } = room.status();
  assert.ok(Math.abs(forNew - (held + 4000)) < 1 && Math.abs(forNew - ceiling * 0.75) < 1);
  let made = 0;
  assert.throws(() => { for (;; made++) save(week, box('Week ' + made, 3 + made / 1000)); }, { status: 507, message: 'storage_full' });
  assert.ok(made >= 1 && scan() <= forNew);
  save(week, box('Week 0', 3));                                   // what it holds, it can still save again
  for (let i = 0; i < 2; i++) save(old, box('Old And Welcome ' + i, 5 + i));
  assert.ok(scan() > forNew && scan() <= ceiling);
  // Every change is told design by design, and the saves that were rolled back left nothing to tell.
  const changes = s.designChanges();
  assert.ok(changes.length === made + 2 && changes.every(({ id, bytes }) => /^[a-f0-9]{12}$/.test(id) && bytes > 0));
  assert.equal(changes.reduce((sum, { bytes }) => sum + bytes, 0), scan() - held);
  assert.deepEqual(s.designChanges(), []);
});

test('an address group\'s storage day counts net bytes: saving and deleting in a loop takes nothing from a neighbour', async (t) => {
  const f = await fixture(t, { ...proxied, env: { ADF_TRUST_PROXY: 'loopback', ADF_ADMIN_KEY: 'test-admin-key' } });
  const share = STORAGE.group_day_bytes;
  t.after(() => { STORAGE.group_day_bytes = share; });
  // A design of 133 bytes whose stats take about 20 KB: the dearest bytes for the fewest sent.
  const fat = (i) => ({ name: 'Churn ' + i, parts: [{ type: 'capsule', material: 'steel', radius: 0.3 + i / 10000,
    height: 1, array: { count: [5, 5, 5], step: [1.2, 1.2, 1.2] } }] });
  const prefix = '2804:18:7c2', elsewhere = '192.0.2.77';
  const churner = await f.signup('Churner'), neighbour = await f.signup('Neighbour'), carrier = await f.signup('Carrier');
  const bytes = async () => (await f.json('/api/admin/stats', { token: 'test-admin-key' })).storage.design_bytes;
  // (The owner's counters also say where the asker is seen to come from: the check that visitors' addresses arrive.)
  const seen = await f.json('/api/admin/stats', from(`${prefix}:9001:0:0:0:1`, 'test-admin-key'));
  assert.deepEqual(seen.caller, { address: `${prefix}:9001:0:0:0:1`, group: `${prefix}::/48` });
  const start = await bytes();
  // The day here is three and a half such designs, so that the test can fill it.
  const first = await f.json('/api/designs', post({ design: fat(999) }, churner.token, elsewhere));
  STORAGE.group_day_bytes = Math.round(3.5 * (await bytes() - start));
  assert.equal((await f.request('/api/designs/' + first.id, { method: 'DELETE', ...from(elsewhere, churner.token) })).status, 204);
  // Save and delete, twenty times over, from one /64: the store does not grow and the day is not spent.
  for (let i = 0; i < 20; i++) {
    const { id } = await f.json('/api/designs', post({ design: fat(i) }, churner.token, `${prefix}:100::1`));
    assert.equal((await f.request('/api/designs/' + id, { method: 'DELETE', ...from(i % 2 ? elsewhere : `${prefix}:100::1`, churner.token) })).status, 204);
  }
  assert.equal(await bytes(), start);
  const mine = (color) => ({ name: 'Mine', parts: [{ type: 'box', material: 'aluminum', size: [2, 1, 1], color }] });
  await f.json('/api/designs', post({ design: mine('#667788') }, neighbour.token, `${prefix}:9001::1`));
  // Deleted from another network, the bytes still go back to the group that was counted for them: nothing is left on it.
  // The same through a ship: saved, loaded, deleted (the ship keeps it), then unloaded, which is what frees it.
  for (let i = 0; i < 6; i++) {
    const { id } = await f.json('/api/designs', post({ design: box('Carried ' + i, 1 + i / 100) }, carrier.token, `${prefix}:200::1`));
    await f.json('/api/manifest/items', post({ design_id: id, add: 1 }, carrier.token, `${prefix}:200::1`));
    assert.equal((await f.request('/api/designs/' + id, { method: 'DELETE', ...from(elsewhere, carrier.token) })).status, 204);
    await f.json('/api/manifest/items', post({ design_id: id, qty: 0 }, carrier.token, elsewhere));
  }
  assert.equal(await bytes(), start + (await f.json('/api/designs?owner=me', from(`${prefix}:9001::1`, neighbour.token))).quota.bytes);
  await f.json('/api/designs', post({ design: box('Mine Too', 3) }, neighbour.token, `${prefix}:9001::1`));
  // Bytes that stay stored do count: four designs kept fill this small day, and then the group waits. A save
  // that adds nothing still passes, and so does a delete; another address is not held back.
  const kept = [];
  for (let i = 0; i < 4; i++) kept.push((await f.json('/api/designs', post({ design: fat(200 + i) }, churner.token, `${prefix}:100::1`))).id);
  const refused = await f.request('/api/designs', post({ design: box('Third', 4) }, neighbour.token, `${prefix}:9001::1`));
  assert.deepEqual([refused.status, (await refused.json()).error, Number(refused.headers.get('retry-after')) > 0], [429, 'storage_rate', true]);
  await f.json('/api/designs', post({ design: mine('#667788') }, neighbour.token, `${prefix}:9001::1`));
  await f.json('/api/designs', post({ design: mine('#778899') }, neighbour.token, `${prefix}:9001::1`));
  await f.json('/api/designs', post({ design: box('Elsewhere', 4) }, neighbour.token, elsewhere));
  // The one who filled the day frees a design: its neighbour saves again.
  assert.equal((await f.request('/api/designs/' + kept[0], { method: 'DELETE', ...from(elsewhere, churner.token) })).status, 204);
  await f.json('/api/designs', post({ design: box('Third', 4) }, neighbour.token, `${prefix}:9001::1`));
});

test('storage refusals reach the player and the agent with their codes, and sign-up stops under the disk floor', async (t) => {
  const f = await fixture(t, { env: { ADF_DESIGN_STORE_MB: '0', ADF_ADMIN_KEY: 'test-admin-key' } });
  const { token } = await f.signup('No Room');
  assert.deepEqual(await f.json('/api/designs', post({ design: box('Refused') }, token), 507), { error: 'storage_full' });
  const stats = await f.json('/api/admin/stats', { token: 'test-admin-key' });
  // The caller's own address as the server sees it, and the group it is counted in. (No proxy is trusted here.)
  assert.deepEqual(stats.caller, { address: '127.0.0.1', group: '127.0.0.1' });
  assert.equal(stats.storage.design_bytes_max, 0);
  assert.ok(stats.storage.design_bytes > 0 && stats.storage.disk_free_bytes > 0);
  assert.equal(stats.refused.storage_full, 1);
  assert.deepEqual(Object.keys(stats.reads).includes('floor_reads') && Object.keys(stats.previews).includes('rendered'), true);
  const full = await fixture(t, { env: { ADF_DISK_FLOOR_MB: String(1e12) } });
  assert.deepEqual(await full.json('/api/auth/signup', post({ name: 'Too Late', password: PASSWORD }), 507), { error: 'storage_full' });
  // Reading goes on.
  assert.equal((await full.request('/api/designs?published=1')).status, 200);
});

// 8. Rules told, and a way out of a full account ----------------------------------

test('an agent is told which field, which rule and how much room, and can delete to make room', { timeout: 60000 }, async (t) => {
  // An account in its first day, three designs short of its quota (made here, not through the API: writes are counted a minute).
  const f = await fixture(t, { manual: true, preview: { draw: async () => png } });
  const dir = path.join(f.dir, 'data');
  await mkdir(dir);
  const before = openStore(dir, 7);
  const record = await hashPassword(PASSWORD);
  try {
    const made = before.transaction(() => before.createAccount({ name: 'Tidy Agent', password: record, via: 'password', now: Date.now() }));
    for (let i = 0; i < YOUNG_QUOTA.count - 2; i++) before.transaction(() => before.saveDesign(made.id, newDesign(box('Version ' + i, 1 + i / 100))));
  } finally { before.close(); }
  await f.start();
  const owner = await f.json('/api/auth/signin', post({ name: 'Tidy Agent', password: PASSWORD })), buyer = await f.signup('Buyer');
  const client = new Client({ name: 'rules-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(f.url() + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + owner.token } } }));
  t.after(() => client.close());
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const adf0Machine = { ...sampleAdf0, kind: 'machine' };
  const withId = { ...adf0Machine, name: 'x1', parts: adf0Machine.parts.map((part) => ({ ...part, id: 'wheel_left' })) };
  for (const name of ['design_validate', 'design_save']) {
    const refused = await call(name, { design: withId });
    assert.equal(refused.isError, true);
    assert.deepEqual(data(refused), { error: 'unknown_design_field', field: 'parts[0].id' });
    assert.match(refused.content[0].text, /^unknown_design_field: parts\[0\]\.id\. Remove that field/);
  }
  assert.deepEqual(data(await call('design_save', { design: { ...adf0Machine, description: 'a rover' } })), { error: 'unknown_design_field', field: 'description' });
  assert.match((await call('design_save', { design: { ...adf0Machine, name: 'Rover <b>' } })).content[0].text, /^bad_design_name\. Use letters, digits/);
  for (const name of ['Rover #2 (v1.1)', 'R/V Explorer']) assert.ok(!(await call('design_save', { design: { ...adf0Machine, name } })).isError, name);
  const guide = (await call('guide', { topic: 'design' })).content[0].text + (await call('guide', { topic: 'limits' })).content[0].text;
  for (const said of [/unknown_design_field/, new RegExp(`${DESIGN_BYTES / 1024} KiB`), /200 designs and 4 MiB/, /50 designs and 512 KiB/, /design_delete/, /at most 48 characters/, /preview_rendering/, /at most 8 JSON-RPC messages/]) assert.match(guide, said);
  const { tools } = await client.listTools();
  const described = Object.fromEntries(tools.map((tool) => [tool.name, tool.description + JSON.stringify(tool.inputSchema)]));
  assert.match(described.design_save, new RegExp(`${DESIGN_BYTES / 1024} KiB`));
  assert.match(described.design_save, /200 designs and 4 MiB/);
  assert.match(described.design_save, /unknown_design_field/);
  // The handshake is short now: it sends the agent to the guide, whose design topic says the rest (above).
  assert.match(client.getInstructions(), /Start with guide/);

  // At the quota: the code says what to do, a delete frees a place, and the list says how much is used.
  const full = await call('design_save', { design: box('One Too Many', 77) });
  assert.equal(data(full).error, 'design_quota');
  assert.match(full.content[0].text, /design_delete/);
  const listed = data(await call('design_list', { owner: 'me', limit: 100 }));
  assert.deepEqual(listed.quota, { designs: YOUNG_QUOTA.count, designs_max: YOUNG_QUOTA.count, bytes: listed.quota.bytes, bytes_max: YOUNG_QUOTA.bytes });
  // The browser is told the same, and both can read past the first page to find what to delete.
  const mine = await f.json('/api/designs?owner=me&limit=100', { token: owner.token });
  assert.deepEqual(mine.quota, listed.quota);
  assert.equal(mine.designs.length, YOUNG_QUOTA.count);
  const second = await f.json('/api/designs?owner=me&limit=20&offset=40', { token: owner.token });
  assert.deepEqual(second.designs.map(({ id }) => id), mine.designs.slice(40, 60).map(({ id }) => id));
  assert.equal(data(await call('design_list', { owner: 'me', limit: 5, offset: 48 })).designs.length, 2);
  assert.equal((await f.json('/api/designs?published=1')).quota, undefined);
  // A design another player's ship carries: deleting it frees the author's place at once, and that cargo keeps it.
  const carried = listed.designs.find(({ name }) => name === 'Version 0').id;
  await f.json(`/api/designs/${carried}/publish`, post(undefined, owner.token));
  await f.json('/api/manifest/items', post({ design_id: carried, qty: 2 }, buyer.token));
  const deleted = await call('design_delete', { id: carried });
  assert.deepEqual(data(deleted), { deleted: carried, quota: { ...listed.quota, designs: YOUNG_QUOTA.count - 1, bytes: data(deleted).quota.bytes } });
  assert.ok(data(deleted).quota.bytes < listed.quota.bytes);
  assert.ok(!(await call('design_save', { design: box('One Too Many', 77) })).isError);
  const cargo = await f.json('/api/manifest', { token: buyer.token });
  assert.deepEqual(cargo.items.map(({ design_id, name, qty }) => [design_id, name, qty]), [[carried, 'Version 0', 2]]);
  assert.equal(cargo.fits, true);
  await f.json('/api/manifest/items', post({ design_id: carried, add: 1 }, buyer.token));
  await f.json('/api/designs/' + carried, { token: buyer.token }, 404);
  // One the owner's own ship carries keeps its place until it is unloaded.
  const own = listed.designs.find(({ name }) => name === 'Version 1').id;
  await f.json('/api/manifest/items', post({ design_id: own, qty: 1 }, owner.token));
  assert.equal(data(await call('design_delete', { id: own })).quota.designs, YOUNG_QUOTA.count);
  await f.json('/api/manifest/items', post({ design_id: own, qty: 0 }, owner.token));
  assert.equal(data(await call('design_list', { owner: 'me', limit: 1 })).quota.designs, YOUNG_QUOTA.count - 1);
  // HTTP delete does the same; unpublish is offered too.
  const last = listed.designs.find(({ name }) => name === 'Version 2').id;
  assert.equal((await f.request('/api/designs/' + last, { method: 'DELETE', token: owner.token })).status, 204);
  const shown = data(await call('design_save', { design: box('Shown', 55) })).id;
  assert.equal(data(await call('design_publish', { id: shown })).published, true);
  assert.equal(data(await call('design_unpublish', { id: shown })).published, false);
  await f.json('/api/designs/' + shown, {}, 404);
});

// 9. Buckets ---------------------------------------------------------------------

test('ground pages have their own count a minute; account streams are shared out by address group', async (t) => {
  const rate = makeLimits(() => 0);
  const viewer = { ip: '100.64.1.1' };
  for (let i = 0; i < 120; i++) rate('worldRead', viewer);
  assert.throws(() => rate('worldRead', viewer), { message: 'rate_limit' });
  for (let i = 0; i < 300; i++) rate('tiles', viewer);
  assert.throws(() => rate('tiles', viewer), { message: 'rate_limit' });
  for (let i = 0; i < 1200; i++) rate('machineSnapshot', viewer);
  // MCP: calls are counted by message; POSTs have a count of their own that only a flood meets.
  for (let i = 0; i < 22; i++) rate('mcp', viewer, { id: 'agent' }, 4);
  assert.throws(() => rate('mcp', viewer, { id: 'agent' }, 4), { message: 'rate_limit' });
  rate('mcp', viewer, { id: 'agent' }, 2);
  for (let i = 0; i < 300; i++) rate('mcpPost', viewer, { id: 'agent' });
  assert.throws(() => rate('mcpPost', viewer, { id: 'agent' }), { message: 'rate_limit' });

  delete process.env.ADF_WORLD;
  t.after(() => { process.env.ADF_WORLD = 'off'; });
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  // (This test asks faster than any browser does, so its budget has no ceilings a second: read-budget.test.js has those.)
  const f = await fixture(t, { ...proxied, worldProviders: new Map([['jezero', flat], ['korolev', flat]]), readBudget: makeReadBudget({ ceiling: {}, clock: () => 0 }) });
  const minute = t.mock.method(Date, 'now', () => 1800000000000);   // reads are counted by the clock's minute
  const get = async (route, ip = '100.64.1.2') => { const res = await f.request(route, from(ip)); await res.arrayBuffer(); return res.status; };
  const tiles = '/api/sites/jezero/tiles?x=0&z=0&radius_m=64';
  for (let i = 0; i < 24; i++) assert.equal(await get(tiles), 200);
  const things = [];
  for (let i = 0; i < 121; i++) things.push(await get('/api/sites/jezero/things?x=0&z=0&radius_m=32'));
  assert.deepEqual([things.filter((status) => status === 200).length, things.at(-1)], [120, 429]);
  assert.equal(await get(tiles), 200, 'the ground still loads when the other reads of the minute are spent');
  assert.equal(await get('/api/sites/jezero/placements'), 200);
  minute.mock.restore();

  const { token } = await f.signup('Streamer');
  const open = [];
  t.after(() => open.forEach((controller) => controller.abort()));
  const stream = async (ip) => {
    const { ticket } = await f.json('/api/events/ticket', post(undefined, token));
    const controller = new AbortController();
    open.push(controller);
    const res = await fetch(f.url() + '/api/events?ticket=' + ticket, { headers: { 'X-Forwarded-For': ip }, signal: controller.signal });
    if (res.status !== 200) await res.arrayBuffer();
    return res.status;
  };
  for (let i = 0; i < EVENT_STREAMS.per_account; i++) assert.equal(await stream('2001:db8:66:' + i + '00::1'), 200);
  assert.equal(await stream('2001:db8:66:900::1'), 429);
});
