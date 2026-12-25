import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { designContent, DESIGN_BODY_LIMIT, DESIGN_BYTES, DESIGN_QUOTA, previewOptions, ApiError } from '../input.js';
import { newDesign } from '../design-input.js';
import { makeLimits, SIGNUP } from '../limits.js';
import { makePreviewCache } from '../previews.js';
import { openStore } from '../storage.js';
import { FOUNDER_STREAM, makeStream } from '../world-stream.js';
import { slowSchedulerSteps } from '../world-timing.js';
import { fixture, makeTestReadBudget, PASSWORD, sample } from './fixture.js';

// A tool reply's JSON: a refusal's data, or the text a reply is sent as.
const data = (reply) => reply.structuredContent ?? JSON.parse(reply.content[0].text);

process.env.ADF_WORLD = 'off';
const box = (name, width = 1) => ({ name, parts: [{ type: 'box', material: 'aluminum', size: [width, 1, 1] }] });
const post = (body, token) => ({ method: 'POST', body, token });

test('new designs are strict and bounded, and legacy content is retained', async (t) => {
  const f = await fixture(t, { manual: true });
  const dir = path.join(f.dir, 'data');
  await mkdir(dir);
  const store = openStore(dir, 7);
  const owner = store.createPlayer('Legacy Designs');
  const legacy = { ...box('<Old Design>'), notes: 'Keep these bytes', parts: [{ ...box('x').parts[0], comment: 'Old field' }] };
  const old = designContent(legacy);
  try { store.transaction(() => store.putDesign(owner.id, { ...old, name: legacy.name })); }
  finally { store.close(); }
  await f.start();
  const alice = await f.signup('Size Rules');
  const stored = () => {
    const db = new DatabaseSync(path.join(dir, 'adf.db'), { readOnly: true });
    try { return db.prepare('SELECT count(*) count, sum(length(CAST(json AS BLOB))) bytes FROM designs').get(); }
    finally { db.close(); }
  };
  const before = stored();
  assert.deepEqual(await f.json('/api/designs', post({ design: { ...box('Valid'), notes: 'unknown' } }, alice.token), 400),
    { error: 'unknown_design_field', field: 'notes' });
  const nested = box('Valid');
  nested.parts[0].array = { count: [1, 1, 1], step: [0, 0, 0], note: 'unknown' };
  assert.deepEqual(await f.json('/api/designs', post({ design: nested }, alice.token), 400),
    { error: 'unknown_design_field', field: 'parts[0].array.note' });
  // Ceilings of their own, so that a slip in input.js cannot pass: a design is at most
  // 192 KiB, and a request that carries one at most 256 KiB.
  assert.ok(DESIGN_BYTES <= 192 * 1024, String(DESIGN_BYTES));
  assert.ok(DESIGN_BODY_LIMIT <= 256 * 1024, String(DESIGN_BODY_LIMIT));
  // Over the cap within the part limit: 600 parts of more than 330 bytes each.
  const part = { ...box('Large').parts[0], pos: [0, 0, 0], color: 'x'.repeat(330) };
  const large = { name: 'Large', parts: Array.from({ length: 600 }, () => part) };
  assert.equal((await f.json('/api/designs', post({ design: large }, alice.token), 413)).error, 'design_too_large');
  assert.equal((await f.json('/api/designs', post({ design: box('<Markup>') }, alice.token), 400)).error, 'bad_design_name');
  const overBody = { ...box('Oversize Request'), padding: 'x'.repeat(257 * 1024) };
  assert.equal((await f.request('/api/designs', post({ design: overBody }, alice.token))).status, 413);
  assert.deepEqual(stored(), before, 'invalid payloads write no design rows or bytes');
  await f.json('/api/designs', post({ design: box('Módulo 2: B-12') }, alice.token));
  assert.deepEqual(await f.json('/api/designs/' + old.id, {}, 404), { error: 'Design not found' });
  await f.close();
  const reopened = openStore(dir, 7);
  try {
    assert.equal(reopened.design(old.id, owner.id).json, old.json);
    assert.equal(reopened.designs({ owner: owner.id, limit: 20 }, owner.id)[0].id, old.id);
    assert.equal(reopened.loadable(old.id, owner.id), true);
  } finally { reopened.close(); }
});

test('account quotas count retained designs and bytes and roll back a refused replacement', async (t) => {
  const f = await fixture(t, { manual: true });
  const dir = path.join(f.dir, 'data');
  await mkdir(dir);
  const store = openStore(dir, 7);
  try {
    // An account past its first day: the full quota (the first day's is in fairness.test.js).
    const old = (name) => store.transaction(() => store.createAccount({ name, via: 'legacy', now: Date.now() - 2 * 86400000 }));
    const owner = old('Quota count');
    const save = (entry, id = owner.id) => store.transaction(() => store.saveDesign(id, newDesign(entry)));
    const initial = newDesign(box('Design 0'));
    for (let i = 0; i < DESIGN_QUOTA.count; i++) save(box('Design ' + i));
    assert.throws(() => save(box('Over count')), { message: 'design_quota' });
    const ship = store.ship(owner.id, 1);
    store.setCargo(ship.id, initial.id, -1, 1);
    assert.throws(() => save(box('Design 0', 0.9)), { message: 'design_quota' });
    assert.equal(store.ownedDesign(owner.id, initial.id).name, 'Design 0');
    store.setCargo(ship.id, initial.id, -1, 0);
    save(box('Design 0', 0.9));
    assert.equal(store.designUsage(owner.id).count, DESIGN_QUOTA.count);

    const legacy = old('Quota bytes');
    const padding = 'x'.repeat(DESIGN_QUOTA.bytes / 3);
    for (let i = 0; i < 3; i++) {
      const design = { ...box('Previous ' + i), notes: padding };
      store.transaction(() => store.putDesign(legacy.id, { ...designContent(design), name: design.name }));
    }
    const before = store.designUsage(legacy.id);
    assert.ok(before.bytes > DESIGN_QUOTA.bytes && before.count < DESIGN_QUOTA.count);
    assert.throws(() => save(box('Over bytes'), legacy.id), { message: 'design_quota' });
    assert.deepEqual(store.designUsage(legacy.id), before);
    save(box('Previous 0'), legacy.id);
    assert.ok(store.designUsage(legacy.id).bytes < DESIGN_QUOTA.bytes);
  } finally { store.close(); }
});

test('preview links snap to presets and cache evicts by both count and bytes', async (t) => {
  assert.deepEqual(previewOptions({ w: '390', h: '260' }), { view: 'iso', w: 320, h: 240 });
  assert.deepEqual(previewOptions({ w: '1600', h: '1600' }), { view: 'iso', w: 960, h: 720 });
  const f = await fixture(t, { manual: true });
  const dir = path.join(f.dir, 'cache');
  await mkdir(dir);
  const older = '123456789abc-iso-641x480.png';
  await writeFile(path.join(dir, older), Buffer.alloc(1));
  const cache = makePreviewCache(dir, { count: 2, bytes: 6 });
  const names = ['iso', 'side', 'front', 'top'].map((view) => '123456789abc-' + view + '-640x480.png');
  const [a, b, c, d] = names;
  await cache.ready;
  assert.deepEqual(await readdir(dir), []);
  await cache.put(a, Buffer.alloc(2));
  await cache.put(b, Buffer.alloc(2));
  assert.equal((await cache.get(a)).length, 2);
  await cache.put(c, Buffer.alloc(2));
  assert.equal(await cache.get(b), null);
  await cache.put(d, Buffer.alloc(5));
  assert.deepEqual(await readdir(dir), [d]);
});

test('drafts are private across HTTP, MCP, cached previews and packing', { timeout: 60000 }, async (t) => {
  const charged = [];
  const reads = makeTestReadBudget();
  const run = reads.run;
  reads.run = (req, fn, kind, minimumMs) => {
    charged.push({ kind, minimumMs });
    return run(req, fn, kind, minimumMs);
  };
  // A picture's size is in its header, which is all this test reads of one.
  const draw = async (_id, { w, h }) => {
    const header = Buffer.alloc(24);
    header.writeUInt32BE(w, 16);
    header.writeUInt32BE(h, 20);
    return header;
  };
  const f = await fixture(t, { preview: { draw }, readBudget: reads });
  const owner = await f.signup('Private Owner');
  const other = await f.signup('Other Reader');
  const key = await f.json('/api/auth/keys', post({}, owner.token), 201);
  const draft = box('A Secret Box');
  const { id } = await f.json('/api/designs', post({ design: draft }, owner.token));
  const route = '/api/designs/' + id;
  assert.deepEqual((await f.json('/api/designs?owner=' + owner.player.id)).designs, []);
  for (const token of [undefined, other.token]) {
    await f.json(route, { token }, 404);
    await f.json(route + '/preview.png', { token }, 404);
    await f.json('/api/designs/validate', post({ id }, token), 404);
  }
  assert.equal((await f.json('/api/designs?owner=me', { token: key.secret })).designs[0].id, id);
  assert.deepEqual((await f.json(route, { token: key.secret })).design, draft);
  assert.equal((await f.json('/api/designs/validate', post({ id }, owner.token))).ok, true);
  const first = await f.request(route + '/preview.png?w=390&h=260', { token: key.secret });
  assert.equal(first.status, 200);
  assert.match(first.headers.get('cache-control'), /no-store/);
  const png = Buffer.from(await first.arrayBuffer());
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [320, 240]);
  const second = await f.request(route + '/preview.png?w=388&h=265', { token: owner.token });
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), png);
  assert.deepEqual(await readdir(path.join(f.dir, 'data', 'previews')), [id + '-iso-320x240.png']);
  assert.equal(charged.filter(({ minimumMs }) => minimumMs).length, 0, 'a render is charged to no request');
  assert.ok(charged.some(({ kind }) => kind === 'design'));
  await f.json(route + '/preview.png?w=390&h=260', {}, 404);
  await f.json('/api/manifest/items', post({ design_id: id, qty: 1 }, other.token), 404);
  assert.equal((await f.json('/api/manifest/items', post({ design_id: id, qty: 1 }, owner.token))).fits, true);

  const mcp = new Client({ name: 'private-test', version: '1' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(f.url() + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + other.token } },
  }));
  t.after(() => mcp.close());
  for (const name of ['design_get', 'design_validate', 'design_preview']) {
    const result = await mcp.callTool({ name, arguments: { id } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^design_not_found: id: Design not found\./);
  }
  const list = await mcp.callTool({ name: 'design_list', arguments: { owner: owner.player.id } });
  assert.deepEqual(data(list).designs, []);
  await f.json(route + '/publish', post(undefined, owner.token));
  assert.deepEqual((await f.json(route)).design, draft);
  await f.json(route + '/unpublish', post(undefined, owner.token));
  await f.json(route, {}, 404);
});

test('sign-up keeps first arrivals eligible after established addresses spend the regular pool', () => {
  let time = 0;
  const rate = makeLimits(() => time);
  const take = (ip) => rate.signupPlace({ ip }).commit();
  const groups = Array.from({ length: 40 }, (_, i) => '192.0.2.' + (i + 1));
  let admitted = 0, refused = 0;
  for (let i = 0; i < 300; i++) for (const group of groups) {
    try { take(group); admitted++; } catch (error) { assert.equal(error.message, 'signup_full'); refused++; }
  }
  // Forty addresses asking for 300 each get their first five, and the regular pool between them.
  assert.equal(admitted, 40 * SIGNUP.first + SIGNUP.regular);
  assert.ok(refused > 0);
  const fresh = '198.51.100.1';
  for (let i = 0; i < SIGNUP.first; i++) take(fresh);
  assert.throws(() => take(fresh), { message: 'signup_full' });
  time = 3600000;
  take(groups[0]);
});

test('moderators hide designs, suspend and restore accounts, and reserved names stay reserved', async (t) => {
  const admin = 'test-only-admin-secret';
  const f = await fixture(t, { env: { ADF_ADMIN_KEY: admin } });
  for (const name of ['f0under', 'A-D-M-1-N', 'SpaceX Official', 'Elon Musk', 'Moderator', '0fficial', 'Support 1']) {
    assert.equal((await f.json('/api/auth/signup', post({ name, password: PASSWORD }), 409)).error, 'name_reserved');
  }
  const { token, player } = await f.signup('Ordinary Pilot');
  const { secret } = await f.json('/api/auth/keys', post({}, token), 201);
  const { id } = await f.json('/api/designs', post({ design: box('Public Box') }, token));
  const route = '/api/designs/' + id;
  const hide = '/api/admin/designs/' + id + '/';
  const account = '/api/admin/accounts/' + player.id + '/';
  await f.json(route + '/publish', post(undefined, token));
  await f.json(hide + 'hide', post(undefined, secret), 401);
  assert.equal((await f.request(hide + 'hide', post(undefined, admin))).status, 204);
  await f.json(route, {}, 404);
  assert.deepEqual((await f.json('/api/designs?owner=' + player.id)).designs, []);
  assert.equal((await f.json(route, { token })).id, id);
  await f.json(route + '/publish', post(undefined, token), 403);
  assert.equal((await f.request(route, { method: 'DELETE', token })).status, 204);
  assert.equal((await f.json('/api/designs', post({ design: box('Public Box') }, token))).id, id);
  assert.equal((await f.json(route + '/publish', post(undefined, token), 403)).error, 'design_hidden');
  // The hold is on the owner: a byte changed, or another name, publishes nothing until the design is restored.
  const { id: changed } = await f.json('/api/designs', post({ design: box('Public Box', 1.001) }, token));
  const { id: renamed } = await f.json('/api/designs', post({ design: box('Another Name', 1.002) }, token));
  for (const other of [changed, renamed]) {
    assert.notEqual(other, id);
    assert.equal((await f.json('/api/designs/' + other + '/publish', post(undefined, token), 403)).error, 'publish_held');
    await f.json('/api/designs/' + other, {}, 404);
  }
  const bystander = await f.signup('Bystander');
  const theirs = await f.json('/api/designs', post({ design: box('Bystander Box', 2) }, bystander.token));
  await f.json('/api/designs/' + theirs.id + '/publish', post(undefined, bystander.token));
  assert.equal((await f.request(hide + 'unhide', post(undefined, admin))).status, 204);
  await f.json('/api/designs/' + renamed + '/publish', post(undefined, token));
  await f.json('/api/designs', post({ design: box('Public Box') }, token));
  await f.json(route + '/publish', post(undefined, token));
  assert.equal((await f.json(route)).id, id);
  const stream = await f.eventStream(token);
  const reader = stream.body.getReader();
  assert.equal((await reader.read()).done, false);
  assert.equal((await f.request(account + 'suspend', post(undefined, admin))).status, 204);
  assert.equal((await reader.read()).done, true);
  await f.json(route, {}, 404);
  await f.json('/api/designs', post({ design: box('Refused') }, secret), 401);
  await f.json('/api/auth/signin', post({ name: player.name, password: PASSWORD }), 401);
  assert.equal((await f.request(account + 'restore', post(undefined, admin))).status, 204);
  assert.equal((await f.json(route)).id, id);
  await f.json('/api/me', { token }, 401);
  assert.equal((await f.json('/api/me', { token: secret })).player.id, player.id);
  await f.json('/api/auth/signin', post({ name: player.name, password: PASSWORD }));
});

test('headers apply to static assets and errors', async (t) => {
  const f = await fixture(t);
  for (const route of ['/content/season0/pathfinder-rover.json', '/api/no-such-route', '/api/catalog']) {
    const res = await f.request(route);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    await res.arrayBuffer();
  }
});

test('deferred stream catch-up is metered and a refused follower releases its slot', async () => {
  const limits = { ...FOUNDER_STREAM, per_site: 2 };
  const mock = () => Object.assign(new EventEmitter(), {
    set() {}, flushHeaders() {}, write: () => true, end() { this.emit('close'); },
  });
  let queries = 0, charged = 0;
  const stream = makeStream({ events: () => { queries++; return { rows: [], through: 1 }; },
    floor: () => 0, sequence: () => 1, now: () => 10, epoch: 'test', limits });
  const a = mock(), b = mock();
  try {
    stream.connect({ ip: '192.0.2.1' }, a, 'jezero', 0, {
      read() { charged++; throw new ApiError(429, 'read_budget'); },
    });
    stream.connect({ ip: '192.0.2.2' }, b, 'jezero', 0, {
      read(fn) { charged++; return fn(); },
    });
    assert.throws(() => stream.connect({ ip: '192.0.2.3' }, mock(), 'jezero', 0), { message: 'streams_full' });
    await setImmediate();
    assert.deepEqual([queries, charged, stream.followers('jezero')], [1, 2, 1]);
    b.end();
  } finally { stream.close(); }
});

test('slow scheduler step logs include duration and job kind and are limited per site and kind', () => {
  let time = 0;
  const logs = [];
  const record = slowSchedulerSteps({ now: () => time, log: (text, data) => logs.push(data) });
  record('forecast', 'jezero', 20);
  record('forecast', 'jezero', 21.14);
  record('forecast', 'jezero', 30);
  record('finish', 'jezero', 34);
  time += 10000;
  record('forecast', 'jezero', 42);
  assert.deepEqual(logs, [
    { kind: 'forecast', site: 'jezero', duration_ms: 21.1, suppressed: 0 },
    { kind: 'finish', site: 'jezero', duration_ms: 34, suppressed: 0 },
    { kind: 'forecast', site: 'jezero', duration_ms: 42, suppressed: 1 },
  ]);
});
