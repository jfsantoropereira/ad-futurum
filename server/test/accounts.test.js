import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { hashPassword, makeKey, verifyPassword } from '../auth.js';
import { addressGroups, addressKey, makeLimits, SIGNUP } from '../limits.js';
import { makeLockout } from '../lockout.js';
import { makeProviders, returnPath, withHashParam } from '../providers.js';
import { openStore } from '../storage.js';
import { fixture, PASSWORD } from './fixture.js';

// A tool reply's JSON: a refusal's data, or the text a reply is sent as.
const data = (reply) => reply.structuredContent ?? JSON.parse(reply.content[0].text);

const box = (name, size = [1, 1, 1]) => ({ format: 'adf/0', name, kind: 'structure', parts: [{ type: 'box', size, material: 'aluminum' }] });
const post = (body, token) => ({ method: 'POST', body, token });
const db = (f) => new DatabaseSync(path.join(f.dir, 'data', 'adf.db'));
// Sign-ups are counted by the clock's minute: hold the clock at the start of the next one.
const holdMinute = (t) => { const at = (Math.floor(Date.now() / 60000) + 1) * 60000; t.mock.method(Date, 'now', () => at); };
const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

test('sign-up, sign-in and the same answer for wrong passwords and unknown names', async (t) => {
  const f = await fixture(t);
  const alice = await f.signup('Alice Pilot');
  assert.match(alice.token, /^adfs_/);
  assert.ok(Date.parse(alice.expires_at) > Date.now() + 29 * 86400000);
  assert.deepEqual((await f.json('/api/auth/signup', post({ name: 'Short pw', password: 'nine char' }), 400)).error, 'short_password');
  assert.deepEqual((await f.json('/api/auth/signup', post({ name: 'No pw' }), 400)).error, 'bad_input');
  assert.deepEqual((await f.json('/api/auth/signup', post({ name: 'alice pilot', password: PASSWORD }), 409)).error, 'name_taken');
  // Any characters, any case, no other rules; NFKC so the same password typed on two keyboards matches.
  await f.json('/api/auth/signup', post({ name: 'Unicode', password: 'ｐａｓｓ ｗｏｒｄ １２' }), 201);
  await f.json('/api/auth/signin', post({ name: 'Unicode', password: 'pass word 12' }));

  // Sign-in mints a new session; whatever token the caller sent is ignored (no fixation).
  const signin = await f.json('/api/auth/signin', post({ name: '  ALICE   pilot ', password: PASSWORD }, alice.token));
  assert.notEqual(signin.token, alice.token);
  assert.deepEqual(signin.player, alice.player);
  assert.equal((await f.json('/api/me', { token: alice.token })).player.name, 'Alice Pilot');

  const wrong = await f.request('/api/auth/signin', post({ name: 'Alice Pilot', password: 'not the password' }));
  const unknown = await f.request('/api/auth/signin', post({ name: 'Nobody Here', password: 'not the password' }));
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(await wrong.json(), await unknown.json());
  assert.deepEqual(await (await f.request('/api/auth/signin', post({ name: 'x', password: 1 }))).json(), { error: 'bad_input' });

  // Same work either way: one scrypt run against a real hash or a dummy one. Counted in CPU time, scrypt's
  // threads included (the server runs in this process), so that other programs on the host do not matter.
  const cost = async (name) => {
    const started = process.cpuUsage();
    assert.equal((await f.request('/api/auth/signin', post({ name, password: 'not the password' }))).status, 401);
    const { user, system } = process.cpuUsage(started);
    return user + system;
  };
  const pilots = ['Alice Pilot', 'Second Pilot', 'Third Pilot'];
  await f.signup(pilots[1]);
  await f.signup(pilots[2]);
  const real = [], missing = [];
  await cost('Ghost');   // makes the dummy hash
  for (let i = 0; i < 5; i++) {
    real.push(await cost(pilots[i % pilots.length]));
    missing.push(await cost(`Ghost ${i}`));
  }
  const ratio = median(real) / median(missing);
  assert.ok(ratio > 0.4 && ratio < 2.5, `cost ratio ${ratio}`);
  const record = await hashPassword('reference pw');
  assert.equal((await verifyPassword('reference pw', null)).ok, false);
  assert.equal((await verifyPassword('reference pw', record)).ok, true);
  // Parameters are stored with the hash; weaker ones verify and ask to be rewritten.
  const weak = await hashPassword('reference pw', { N: 2 ** 14, r: 8, p: 1, len: 32 });
  assert.deepEqual(await verifyPassword('reference pw', weak), { ok: true, rehash: true });
  assert.equal(JSON.parse(record).N, 2 ** 15);
});

test('password guessing locks a name for a while, then the right password works', async (t) => {
  const f = await fixture(t);
  await f.signup('Locked Out');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const attempt = (name, password) => f.request('/api/auth/signin', post({ name, password }));
  for (const name of ['Locked Out', 'Not A Player']) {
    for (let i = 0; i < 4; i++) assert.equal((await attempt(name, 'wrong password ' + i)).status, 401);
    assert.equal((await attempt(name, 'wrong password 4')).status, 401);
    const locked = await attempt(name, PASSWORD);
    assert.equal(locked.status, 429);
    assert.deepEqual(await locked.json(), { error: 'locked' });
    assert.equal(locked.headers.get('Retry-After'), '1');
  }
  now += 1100;
  assert.equal((await attempt('Locked Out', PASSWORD)).status, 200);
  // Success clears the count for that address.
  for (let i = 0; i < 4; i++) assert.equal((await attempt('Locked Out', 'wrong again ' + i)).status, 401);
  assert.equal((await attempt('Locked Out', PASSWORD)).status, 200);
});

test('a distributed guesser slows a name but cannot shut its owner out', () => {
  let clock = 0;
  const lockout = makeLockout(() => clock);
  lockout.success('victim', '203.0.113.7');
  for (let i = 0; i < 50; i++) {
    const ip = `198.51.100.${i}`;
    lockout.check('victim', ip);
    lockout.fail('victim', ip);
  }
  // A clean retry has a slot separate from regular attempts.
  lockout.check('victim', '198.51.100.1');
  assert.throws(() => lockout.check('victim', '198.51.100.2'), { message: 'locked' });
  assert.throws(() => lockout.check('victim', '192.0.2.1'), { message: 'locked', retryAfter: 1 });
  clock += 1000;
  assert.throws(() => lockout.check('victim', '192.0.2.2'), { message: 'locked' });
  lockout.check('victim', '192.0.2.1');
  // The owner's known address is never throttled.
  for (let i = 0; i < 10; i++) lockout.check('victim', '203.0.113.7');
  clock += 2000;
  lockout.check('victim', '192.0.2.2');
  for (let i = 0; i < 5; i++) lockout.fail('ipv6 pilot', `2001:db8:1:1${i}::1`);
  assert.throws(() => lockout.check('ipv6 pilot', '2001:db8:1:fe::1'), { message: 'locked' });
  assert.throws(() => lockout.check('ipv6 pilot', '2001:db8:1:100::1'), { message: 'locked' }, 'a /48 is one group');
  lockout.check('ipv6 pilot', '2001:db8:2:100::1');
  // Per address the wait doubles and stops at 15 minutes.
  for (let i = 0; i < 30; i++) lockout.fail('other', '192.0.2.9');
  clock += 15 * 60000 + 1;
  lockout.check('other', '192.0.2.9');
});

test('IPv6 rate limits group addresses by /64 and /48, and sign-up places are counted when taken', () => {
  assert.equal(addressKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
  assert.equal(addressKey('2001:db8:1:2:ffff:ffff:ffff:ffff'), '2001:db8:1:2::/64');
  assert.equal(addressKey('2001:DB8::1'), '2001:db8:0:0::/64');
  assert.equal(addressKey('::ffff:192.0.2.1'), '192.0.2.1');
  assert.deepEqual(addressGroups('0:0:0:0:0:FFFF:c000:0201'), ['192.0.2.1']);
  assert.deepEqual(addressGroups('2001:db8:1:aabc::1'), ['2001:db8:1:aabc::/64', '2001:db8:1::/48']);
  const rate = makeLimits(() => 0);
  for (let i = 0; i < 30; i++) rate('signup', { ip: `2001:db8:1:2::${i.toString(16)}` });
  assert.throws(() => rate('signup', { ip: '2001:db8:1:2::ffff' }), { message: 'rate_limit' });
  assert.throws(() => rate('signup', { ip: '2001:db8:1:3::1' }), { message: 'rate_limit' });
  assert.throws(() => rate('signup', { ip: '2001:db8:1:100::1' }), { message: 'rate_limit' }, 'the /56 next door is the same /48');
  rate('signup', { ip: '2001:db8:2:100::1' });
  let clock = 0;
  const globalRate = makeLimits(() => clock);
  const address = { ip: '192.0.2.1' };
  // One address on a quiet hour: as many as it could make before this release.
  for (let i = 0; i < SIGNUP.quiet; i++) globalRate.signupPlace(address).commit();
  assert.throws(() => globalRate.signupPlace(address), { message: 'signup_full', retryAfter: 3600 });
  globalRate.signupPlace({ ip: '192.0.2.2' }).commit();
  clock += 3600000;
  globalRate.signupPlace(address).commit();
  // Fill the table: new addresses then share an overflow budget instead of all being refused.
  for (let i = 0; i < 100000; i++) rate('signin', { ip: `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}` });
  for (let i = 0; i < 100; i++) rate('signin', { ip: `11.0.0.${i}` });
  assert.ok(rate.refused().signup >= 1);
});

test('client addresses come from the socket unless a local proxy is configured', async (t) => {
  const direct = await fixture(t, { env: {} });
  const proxy = await fixture(t, { env: { ADF_TRUST_PROXY: 'loopback' } });
  const route = '/api/auth/signup';
  holdMinute(t);
  const short = (i, header) => ({ ...post({ name: `Pilot ${i}`, password: 'short' }), headers: { 'X-Forwarded-For': header } });
  await Promise.all(Array.from({ length: 30 }, (_, i) => direct.json(route, short(i, `192.0.2.${i + 1}`), 400)));
  await direct.json(route, short(30, '192.0.2.31'), 429);
  await Promise.all(Array.from({ length: 30 }, (_, i) => proxy.json(route, short(i, '192.0.2.1'), 400)));
  await proxy.json(route, short(31, '192.0.2.2, 192.0.2.1'), 429);
  await proxy.json(route, short(32, '192.0.2.2'), 400);
});

test('sessions slide, expire, are listed and revoked, and a password change ends them all', async (t) => {
  const f = await fixture(t);
  const first = await f.signup('Session Pilot');
  const second = await f.json('/api/auth/signin', { ...post({ name: 'Session Pilot', password: PASSWORD }), headers: { 'User-Agent': 'Phone browser' } });
  const listed = (await f.json('/api/auth/sessions', { token: second.token })).sessions;
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.find((s) => s.current).agent, 'Phone browser');
  assert.equal(JSON.stringify(listed).includes(second.token), false);
  const other = listed.find((s) => !s.current);
  assert.equal((await f.request(`/api/auth/sessions/${other.id}`, { method: 'DELETE', token: second.token })).status, 204);
  await f.json('/api/me', { token: first.token }, 401);
  await f.json('/api/auth/sessions/nope', { method: 'DELETE', token: second.token }, 404);

  // Sliding renewal: a session used after an hour moves its end 30 days out.
  const sql = db(f);
  t.after(() => sql.close());
  const soon = Date.now() + 60000;
  sql.prepare('UPDATE sessions SET used_at = ?, expires_at = ?').run(Date.now() - 2 * 3600000, soon);
  await f.json('/api/me', { token: second.token });
  assert.ok(sql.prepare('SELECT expires_at FROM sessions').get().expires_at > Date.now() + 29 * 86400000);
  // ...but never past 180 days from sign-in.
  sql.prepare('UPDATE sessions SET created_at = ?, used_at = ?').run(Date.now() - 179.5 * 86400000, Date.now() - 2 * 3600000);
  await f.json('/api/me', { token: second.token });
  assert.ok(sql.prepare('SELECT expires_at FROM sessions').get().expires_at < Date.now() + 86400000);
  sql.prepare('UPDATE sessions SET expires_at = ?').run(Date.now() - 1);
  await f.json('/api/me', { token: second.token }, 401);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);

  // At most 20 sessions per account: the least recently used go first.
  const store = openStore(path.join(f.dir, 'data'), 7), tokens = [];
  try { for (let i = 0; i < 20; i++) tokens.push(store.createSession(first.player.id, '', Date.now() - 60000 + i).token); } finally { store.close(); }
  tokens.push((await f.json('/api/auth/signin', post({ name: 'Session Pilot', password: PASSWORD }))).token);
  await f.json('/api/me', { token: tokens[0] }, 401);
  await f.json('/api/me', { token: tokens[20] });

  const third = tokens[20];
  await f.json('/api/auth/password', post({ password: 'wrong current pw', new_password: 'a brand new password' }, third), 401);
  await f.json('/api/auth/password', post({ password: PASSWORD, new_password: 'too short' }, third), 400);
  const changed = await f.json('/api/auth/password', post({ password: PASSWORD, new_password: 'a brand new password' }, third));
  await f.json('/api/me', { token: third }, 401);
  await f.json('/api/me', { token: tokens[19] }, 401);
  await f.json('/api/me', { token: changed.token });
  await f.json('/api/auth/signin', post({ name: 'Session Pilot', password: PASSWORD }), 401);
  const fresh = await f.json('/api/auth/signin', post({ name: 'Session Pilot', password: 'a brand new password' }));
  assert.equal((await f.request('/api/auth/signout', { method: 'POST', token: fresh.token })).status, 204);
  await f.json('/api/me', { token: fresh.token }, 401);
  await f.json('/api/me', { token: changed.token });
});

test('agent keys are shown once, rotate and revoke, and cannot manage the account', async (t) => {
  const f = await fixture(t, { publicUrl: 'https://colony.example' });
  const { token: session, player } = await f.signup('Key Holder');
  const created = await f.json('/api/auth/keys', post({ label: 'claude' }, session), 201);
  assert.match(created.secret, /^adfk_[A-Za-z0-9_-]{43}$/);
  assert.equal(created.key.hint, created.secret.slice(-4));
  const mcp = (key) => ({ url: 'https://colony.example/mcp', key,
    command: `claude mcp add --transport http adfuturum https://colony.example/mcp --header "Authorization: Bearer ${key}"`,
    link: `https://colony.example/mcp/${key}` });
  assert.deepEqual(created.mcp, mcp(created.secret));
  const listed = await f.json('/api/auth/keys', { token: session });
  assert.deepEqual(listed.keys.map(({ id, label, legacy }) => [id, label, legacy]), [[created.key.id, 'claude', false]]);
  assert.equal(JSON.stringify(listed).includes(created.secret), false);
  assert.deepEqual((await f.json('/api/me', { token: session })).mcp,
    { url: 'https://colony.example/mcp', key: null, command: null, link: null, keys: listed.keys });

  const key = created.secret;
  const asAgent = await f.json('/api/me', { token: key });
  assert.equal(asAgent.auth, 'agent');
  assert.equal(asAgent.mcp.key, key);
  assert.equal(asAgent.mcp.keys, undefined);
  const design = await f.json('/api/designs', post({ design: box('Agent crate') }, key));
  await f.json('/api/manifest/items', post({ design_id: design.id, add: 1 }, key));
  for (const [route, method, body] of [
    ['/api/auth/keys', 'GET'], ['/api/auth/keys', 'POST', {}], [`/api/auth/keys/${created.key.id}`, 'DELETE'],
    [`/api/auth/keys/${created.key.id}/rotate`, 'POST'], ['/api/auth/sessions', 'GET'], ['/api/auth/sessions', 'DELETE'],
    ['/api/auth/password', 'POST', { password: PASSWORD, new_password: 'agent takes over' }],
    ['/api/auth/signout', 'POST'], ['/api/auth/identities/fake', 'DELETE'],
    ['/api/auth/providers/github/start', 'POST', { link: true }],
  ]) {
    assert.deepEqual(await f.json(route, { method, body, token: key }, 403), { error: 'agent_key' }, route);
  }
  // A key over MCP reaches game tools only.
  const client = new Client({ name: 'key-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(f.url() + '/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  }));
  const names = (await client.listTools()).tools.map(({ name }) => name);
  assert.ok(names.includes('manifest_add') && names.includes('ships_list'));
  assert.ok(!names.some((name) => /key|session|password|signin|signup|account|identity|auth/.test(name)));
  const ships = await client.callTool({ name: 'ships_list', arguments: {} });
  assert.deepEqual(data(ships).ships.map(({ number, pieces }) => [number, pieces]), [[1, 1], [2, 0], [3, 0]]);

  const rotated = await f.json(`/api/auth/keys/${created.key.id}/rotate`, post(undefined, session));
  assert.equal(rotated.key.id, created.key.id);
  assert.notEqual(rotated.secret, key);
  assert.deepEqual(rotated.mcp, mcp(rotated.secret));
  await f.json('/api/me', { token: key }, 401);
  assert.equal((await f.json('/api/me', { token: rotated.secret })).player.id, player.id);
  assert.equal((await f.request(`/api/auth/keys/${created.key.id}`, { method: 'DELETE', token: session })).status, 204);
  await f.json('/api/me', { token: rotated.secret }, 401);
  await f.json(`/api/auth/keys/${created.key.id}`, { method: 'DELETE', token: session }, 404);
  await f.json('/api/auth/keys', post({ label: 'x'.repeat(41) }, session), 400);
  for (let i = 0; i < 10; i++) await f.json('/api/auth/keys', post({}, session), 201);
  assert.deepEqual(await f.json('/api/auth/keys', post({}, session), 409), { error: 'key_limit' });
  // Tickets are not bearer credentials.
  const { ticket } = await f.json('/api/events/ticket', post(undefined, session));
  await f.json('/api/me', { token: ticket }, 401);
});

test('a legacy callsign key keeps working and claims its account once', async (t) => {
  const f = await fixture(t, { manual: true });
  const dir = path.join(f.dir, 'data');
  await mkdir(dir);
  const store = openStore(dir, 7);
  const legacy = makeKey();
  const old = store.createPlayer('Old Timer', legacy.keyHash);
  store.close();
  await f.start();
  const token = legacy.token;
  const before = await f.json('/api/me', { token });
  assert.equal(before.auth, 'legacy');
  assert.deepEqual(before.account, { password: false, claimed: false, providers: [], created_at: before.account.created_at });
  assert.equal(before.mcp.key, token);
  assert.equal(before.mcp.command.includes(token), true);
  assert.deepEqual(before.mcp.keys.map(({ legacy, hint }) => [legacy, hint]), [[true, null]]);
  // an old key signs in by header only: it is offered no link, since none would work
  assert.equal(before.mcp.key, token);
  assert.equal(before.mcp.link, null);
  const legacyId = before.mcp.keys[0].id;
  assert.deepEqual(await f.json(`/api/auth/keys/${legacyId}/rotate`, post(undefined, token), 409), { error: 'last_sign_in' });
  assert.deepEqual(await f.json(`/api/auth/keys/${legacyId}`, { method: 'DELETE', token }, 409), { error: 'last_sign_in' });
  const design = await f.json('/api/designs', post({ design: box('Old crate') }, token));
  await f.json('/api/manifest/items', post({ design_id: design.id, qty: 2 }, token));
  // Until claimed the old key is the browser token, so it may make an agent key...
  const spare = await f.json('/api/auth/keys', post({ label: 'spare' }, token), 201);
  // ...and set the first password, which claims the account and returns a session.
  await f.json('/api/auth/password', post({ new_password: 'short' }, token), 400);
  const claimed = await f.json('/api/auth/password', post({ new_password: 'claimed at last' }, token));
  assert.match(claimed.token, /^adfs_/);
  assert.deepEqual(claimed.player, { id: old.id, name: 'Old Timer' });
  const after = await f.json('/api/me', { token });
  assert.equal(after.account.claimed, true);
  assert.deepEqual(after.ships.map(({ pieces }) => pieces), [2, 0, 0]);
  // From now on the old key is an agent key: it still builds, but cannot manage the account.
  await f.json('/api/manifest/items', post({ design_id: design.id, add: 1 }, token));
  assert.deepEqual(await f.json('/api/auth/password', post({ new_password: 'agent wants in' }, token), 403), { error: 'agent_key' });
  await f.json('/api/auth/keys', { token }, 403);
  await f.json('/api/auth/signin', post({ name: 'old timer', password: 'claimed at last' }));
  await f.json('/api/me', { token: spare.secret });
  // Revoking the old key ends it everywhere, including the column old code would read.
  assert.equal((await f.request(`/api/auth/keys/${legacyId}`, { method: 'DELETE', token: claimed.token })).status, 204);
  await f.json('/api/me', { token }, 401);
  const sql = db(f);
  assert.equal(sql.prepare('SELECT key_hash FROM players WHERE id = ?').get(old.id).key_hash, null);
  sql.close();
});

test('the event stream takes a one-use ticket and never a long-lived token in the URL', async (t) => {
  const f = await fixture(t);
  // (No admin key is set here: the admin counters are not there at all.)
  await f.json('/api/admin/stats', { headers: { Authorization: 'Bearer anything' } }, 404);
  const { token } = await f.signup('Streamer');
  await f.json('/api/events/ticket', { method: 'POST' }, 401);
  const { ticket, expires_at } = await f.json('/api/events/ticket', post(undefined, token));
  assert.match(ticket, /^adft_/);
  assert.ok(Date.parse(expires_at) <= Date.now() + 60000);
  const stream = await fetch(f.url() + '/api/events?ticket=' + ticket, { signal: AbortSignal.timeout(5000) });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), ': connected\n\n');
  await reader.cancel();
  assert.equal((await f.request('/api/events?ticket=' + ticket)).status, 401);
  assert.equal((await f.request('/api/events?ticket=adft_' + 'A'.repeat(43))).status, 401);
  assert.equal((await f.request('/api/events?token=' + token)).status, 401);
  const header = await fetch(f.url() + '/api/events', { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
  assert.equal(header.status, 200);
  await header.body.cancel();
});

test('session revocation ends its streams and password changes end all account streams', async (t) => {
  const f = await fixture(t);
  const first = await f.signup('Stream Pilot');
  const second = await f.json('/api/auth/signin', post({ name: first.player.name, password: PASSWORD }));
  async function stream(token) {
    const response = await fetch(f.url() + '/api/events', {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000),
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    assert.equal(Buffer.from((await reader.read()).value).toString(), ': connected\n\n');
    return reader;
  }
  const oldReader = await stream(first.token);
  const currentReader = await stream(second.token);
  const { secret } = await f.json('/api/auth/keys', post({}, second.token), 201);
  const agentReader = await stream(secret);
  const device = await f.json('/api/auth/keys', post({ label: 'device' }, second.token), 201);
  const deviceReader = await stream(device.secret);
  const oldTicket = await f.json('/api/events/ticket', post(undefined, first.token));
  assert.equal((await f.request('/api/auth/keys/' + device.key.id, { method: 'DELETE', token: second.token })).status, 204);
  assert.equal((await deviceReader.read()).done, true);
  assert.equal((await f.request('/api/auth/signout', post(undefined, first.token))).status, 204);
  assert.equal((await oldReader.read()).done, true);
  await f.json('/api/events?ticket=' + oldTicket.ticket, {}, 401);
  await f.json('/api/designs', post({ design: box('Stream crate') }, second.token));
  for (const reader of [currentReader, agentReader]) assert.match(Buffer.from((await reader.read()).value).toString(), /^event: design\n/);
  const changed = await f.json('/api/auth/password', post({ password: PASSWORD, new_password: 'another long password' }, second.token));
  assert.equal((await currentReader.read()).done, true);
  assert.equal((await agentReader.read()).done, true);
  await f.json('/api/me', { token: changed.token });
});

// A provider served from the test: authorize is simulated by `consent`, the token
// endpoint checks the client secret, the redirect URI and the PKCE verifier.
async function fakeProvider(t) {
  const grants = new Map(), tokens = new Map();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fake');
    const send = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname === '/token' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = Object.fromEntries(new URLSearchParams(raw));
      const grant = grants.get(body.code);
      grants.delete(body.code);
      const challenge = body.code_verifier && createHash('sha256').update(body.code_verifier).digest('base64url');
      if (!grant || body.grant_type !== 'authorization_code' || body.client_id !== 'fake-id' || body.client_secret !== 'fake-secret' ||
          body.redirect_uri !== grant.redirect_uri || challenge !== grant.challenge) return send(400, { error: 'invalid_grant' });
      const access = randomBytes(16).toString('hex');
      tokens.set(access, grant.user);
      return send(200, { access_token: access, token_type: 'bearer' });
    }
    if (url.pathname === '/user') {
      const user = tokens.get(/^Bearer (\w+)$/.exec(req.headers.authorization ?? '')?.[1]);
      return user ? send(200, user) : send(401, { error: 'unauthorized' });
    }
    send(404, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const def = (name) => ({ name, env: 'ADF_FAKE', authorize_url: base + '/authorize', token_url: base + '/token',
    user_url: base + '/user', scope: 'profile', token_auth: 'post', subject: 'id', suggest: 'login' });
  return {
    defs: { fake: def('Fake'), fake2: def('Fake Two') },
    // The user approves at the provider, which sends the browser back with a code.
    consent(location, user, challenge) {
      const url = new URL(location);
      assert.equal(url.origin + url.pathname, base + '/authorize');
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(url.searchParams.get('client_id'), 'fake-id');
      const code = randomBytes(8).toString('hex');
      grants.set(code, { user, challenge: challenge ?? url.searchParams.get('code_challenge'), redirect_uri: url.searchParams.get('redirect_uri') });
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state'));
      return { back, code, state: url.searchParams.get('state'), challenge: url.searchParams.get('code_challenge') };
    },
  };
}

async function providerFixture(t) {
  const fake = await fakeProvider(t);
  const f = await fixture(t, {
    env: { ADF_FAKE_CLIENT_ID: 'fake-id', ADF_FAKE_CLIENT_SECRET: 'fake-secret', ADF_ADMIN_KEY: 'owner-secret-key' },
    authProviders: fake.defs,
  });
  const local = (url) => f.url() + url.pathname + url.search;
  // Starts a flow the way the browser does and returns the provider URL and the cookie.
  async function start(id, { token, link, returnTo, cookie } = {}) {
    let response;
    if (token || link) {
      response = await fetch(f.url() + `/api/auth/providers/${id}/start`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...(cookie && { Cookie: cookie }) },
        body: JSON.stringify({ link, return_to: returnTo }),
      });
      const body = await response.json();
      if (response.status !== 200) return { status: response.status, body };
      return { location: body.url, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? cookie };
    }
    response = await fetch(f.url() + `/api/auth/providers/${id}/start` + (returnTo ? '?return_to=' + encodeURIComponent(returnTo) : ''),
      { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
    if (response.status !== 302) return { status: response.status, body: await response.json() };
    const setCookie = response.headers.get('set-cookie');
    assert.match(setCookie, /^adf_oauth=[\w-]{43}; Path=\/api\/auth\/providers; Max-Age=600; HttpOnly; SameSite=Lax$/);
    return { location: response.headers.get('location'), cookie: setCookie.split(';')[0] };
  }
  async function callback(back, cookie) {
    const response = await fetch(local(back), { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    const location = new URL(response.headers.get('location'));
    assert.equal(location.origin, new URL(f.url()).origin.replace('127.0.0.1', 'localhost'));
    const [route, query = ''] = location.hash.slice(1).split('?');
    return { route, path: location.pathname, ...Object.fromEntries(new URLSearchParams(query)) };
  }
  const finish = (code, cookie, name, status = 200) => fetch(f.url() + '/api/auth/providers/finish', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: JSON.stringify({ code, ...(name !== undefined && { name }) }),
  }).then(async (response) => {
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  });
  // A whole sign-in or sign-up with one identity.
  async function signInWith(id, user, name) {
    const { location, cookie } = await start(id);
    const { back } = fake.consent(location, user);
    const { auth } = await callback(back, cookie);
    const first = await finish(auth, cookie);
    if (!first.signup) return first;
    return finish(auth, cookie, name, 201);
  }
  async function link(id, token, user) {
    const { location, cookie } = await start(id, { token, link: true });
    return callback(fake.consent(location, user).back, cookie);
  }
  return { f, fake, start, callback, finish, signInWith, link };
}

test('the provider list has every provider off with an empty credentials environment', async (t) => {
  const f = await fixture(t, { env: {} });
  assert.deepEqual((await f.json('/api/auth/providers')).providers, [
    { id: 'x', name: 'X', on: false }, { id: 'github', name: 'GitHub', on: false }, { id: 'google', name: 'Google', on: false },
  ]);
});

test('providers are off without credentials and on with them', async (t) => {
  const { f, start } = await providerFixture(t);
  const { providers } = await f.json('/api/auth/providers');
  assert.deepEqual(providers, [
    { id: 'x', name: 'X', on: false }, { id: 'github', name: 'GitHub', on: false },
    { id: 'google', name: 'Google', on: false }, { id: 'fake', name: 'Fake', on: true }, { id: 'fake2', name: 'Fake Two', on: true },
  ]);
  for (const id of ['x', 'github', 'google']) {
    assert.deepEqual(await start(id), { status: 404, body: { error: 'provider_off' } });
    assert.deepEqual((await f.json(`/api/auth/providers/${id}/start`, post({}), 404)), { error: 'provider_off' });
  }
  assert.deepEqual(await start('nope'), { status: 404, body: { error: 'no_provider' } });
  assert.deepEqual(await start('__proto__'), { status: 404, body: { error: 'no_provider' } });
});

test('provider sign-up, sign-in, state, cookie and PKCE checks', async (t) => {
  const { f, fake, start, callback, finish, signInWith } = await providerFixture(t);
  // Return paths stay on this site.
  for (const bad of ['//evil.example/', 'https://evil.example/', '/\\evil.example', '/ok\nLocation: x', 'javascript:alert(1)', '/..//evil.example']) {
    assert.deepEqual(await start('fake', { returnTo: bad }), { status: 400, body: { error: 'bad_return' } }, bad);
  }
  assert.equal(returnPath('/#/factory?x=1'), '/#/factory?x=1');
  assert.equal(returnPath('/?auth=old&x=1&auth_error=old#/factory?%6cinked=x&tag=y&auth=old'), '/?x=1#/factory?tag=y');
  assert.equal(withHashParam('/', 'auth', 'c'), '/#/?auth=c');
  assert.equal(withHashParam('/#/factory?x=1', 'auth', 'c'), '/#/factory?x=1&auth=c');

  const { location, cookie } = await start('fake', { returnTo: '/#/factory' });
  const url = new URL(location);
  assert.equal(url.searchParams.get('redirect_uri'), f.url().replace('127.0.0.1', 'localhost') + '/api/auth/providers/fake/callback');
  assert.equal(url.searchParams.get('scope'), 'profile');
  const { back } = fake.consent(location, { id: 4242, login: 'octo-pilot' });
  // No cookie, or another browser's cookie: the state is refused and burned.
  const stolen = await callback(back, undefined);
  assert.deepEqual([stolen.route, stolen.auth_error], ['/factory', 'bad_state']);
  const replay = await callback(back, cookie);
  assert.equal(replay.auth_error, 'bad_state');

  const second = await start('fake', { returnTo: '/#/factory', cookie });
  assert.equal(second.cookie, cookie);
  const other = await start('fake');
  const consent = fake.consent(second.location, { id: 4242, login: 'octo-pilot' });
  assert.equal((await callback(consent.back, other.cookie)).auth_error, 'bad_state');
  // A code issued for one flow's PKCE challenge cannot finish another flow.
  const third = await start('fake', { cookie });
  const fourth = await start('fake', { cookie });
  const fourthState = new URL(fourth.location).searchParams.get('state');
  const swapped = fake.consent(third.location, { id: 4242 });
  swapped.back.searchParams.set('state', fourthState);
  assert.equal((await callback(swapped.back, cookie)).auth_error, 'provider_failed');
  // Wrong provider in the callback path.
  const fifth = await start('fake', { cookie });
  const wrongPath = fake.consent(fifth.location, { id: 4242 }).back;
  wrongPath.pathname = wrongPath.pathname.replace('/fake/', '/fake2/');
  assert.equal((await callback(wrongPath, cookie)).auth_error, 'bad_state');
  // The user says no at the provider.
  const sixth = await start('fake', { cookie, returnTo: '/#/starbase' });
  const denied = fake.consent(sixth.location, { id: 1 }).back;
  denied.searchParams.delete('code');
  denied.searchParams.set('error', 'access_denied');
  assert.deepEqual(await callback(denied, cookie), { route: '/starbase', path: '/', auth_error: 'denied' });

  // The real flow: back to the page it started from with a one-use code.
  const seventh = await start('fake', { cookie, returnTo: '/#/factory' });
  const done = await callback(fake.consent(seventh.location, { id: 4242, login: 'octo-pilot' }).back, cookie);
  assert.equal(done.route, '/factory');
  await finish(done.auth, undefined, undefined, 400);
  await finish(done.auth, other.cookie, undefined, 400);
  assert.deepEqual(await finish(done.auth, cookie), { signup: true, provider: 'fake', suggest: 'octo-pilot' });
  assert.deepEqual(await finish(done.auth, cookie, 'founder', 409), { error: 'name_reserved' });
  const created = await finish(done.auth, cookie, 'Octo Pilot', 201);
  assert.match(created.token, /^adfs_/);
  assert.deepEqual(await finish(done.auth, cookie, 'Octo Pilot', 400), { error: 'bad_code' });
  const me = await f.json('/api/me', { token: created.token });
  assert.deepEqual(me.account.providers.map(({ provider }) => provider), ['fake']);
  assert.equal(me.account.password, false);
  assert.deepEqual(me.ships.map(({ number }) => number), [1, 2, 3]);

  // The same identity signs back into the same account, with no new ships.
  const again = await signInWith('fake', { id: 4242 });
  assert.deepEqual(again.player, created.player);
  assert.notEqual(again.token, created.token);
  assert.equal((await f.json('/api/me', { token: again.token })).ships.length, 3);
  // A provider-only account cannot sign in with a password it does not have.
  await f.json('/api/auth/signin', post({ name: 'Octo Pilot', password: 'anything at all' }), 401);
  // Nor drop its only way in.
  assert.deepEqual(await f.json('/api/auth/identities/fake', { method: 'DELETE', token: again.token }, 409), { error: 'last_sign_in' });
  const pendingLink = await start('fake2', { token: again.token, link: true });
  const changed = await f.json('/api/auth/password', post({ new_password: 'now with a password' }, again.token));
  const late = await callback(fake.consent(pendingLink.location, { id: 4243 }).back, pendingLink.cookie);
  assert.equal(late.auth_error, 'bad_state');
  assert.deepEqual((await f.json('/api/me', { token: changed.token })).account.providers.map(({ provider }) => provider), ['fake']);
  const unlinked = await f.json('/api/auth/identities/fake', { method: 'DELETE', token: changed.token });
  assert.deepEqual(unlinked.providers, []);
});

test('pending provider state expires oldest-first within an address group', async () => {
  const providers = makeProviders({
    env: { ADF_GITHUB_CLIENT_ID: 'test', ADF_GITHUB_CLIENT_SECRET: 'test' },
    publicUrl: () => 'http://localhost',
  });
  const start = (ip) => providers.start('github', { ip, returnTo: '/' });
  const check = ({ url, nonce }, message) => assert.rejects(providers.callback('github', {
    state: new URL(url).searchParams.get('state'), error: 'access_denied',
  }, nonce), { message });
  const first = start('2001:db8:77:ab00::1');
  const unrelated = start('2001:db8:78:ac00::1');
  let latest;
  for (let i = 1; i <= 20; i++) latest = start(`2001:db8:77:ab${i.toString(16).padStart(2, '0')}::1`);
  await check(first, 'bad_state');
  await check(latest, 'denied');
  await check(unrelated, 'denied');
});

test('only a provider finish making a new account uses the shared sign-up budget', async (t) => {
  const { f, fake, start, callback, finish } = await providerFixture(t);
  holdMinute(t);
  const flow = await start('fake');
  const { auth } = await callback(fake.consent(flow.location, { id: 10 }).back, flow.cookie);
  for (let i = 0; i < 30; i++) {
    await f.json('/api/auth/signup', post({ name: `Pilot ${i}`, password: 'short' }), 400);
  }
  assert.equal((await finish(auth, flow.cookie)).signup, true);
  assert.deepEqual(await finish(auth, flow.cookie, 'Provider pilot', 429), { error: 'rate_limit' });
});

test('every account has three ships from the start, and linking a provider adds none', async (t) => {
  const { f, link, signInWith } = await providerFixture(t);
  const ships = async (token) => (await f.json('/api/me', { token })).ships.map(({ number }) => number);
  const alice = await f.signup('Link Alice');
  const bob = await f.signup('Link Bob');
  assert.deepEqual(await ships(alice.token), [1, 2, 3]);
  assert.deepEqual(await link('fake', alice.token, { id: 'alice-gh' }), { route: '/', path: '/', linked: 'fake' });
  assert.deepEqual(await ships(alice.token), [1, 2, 3]);
  // The same identity cannot belong to a second account; one identity per provider per account.
  assert.equal((await link('fake', bob.token, { id: 'alice-gh' })).auth_error, 'identity_taken');
  assert.equal((await link('fake', alice.token, { id: 'alice-other' })).auth_error, 'provider_linked');
  assert.equal((await link('fake2', alice.token, { id: 'alice-two' })).linked, 'fake2');
  assert.deepEqual(await ships(alice.token), [1, 2, 3]);

  // Unlinking keeps every ship and its cargo; relinking elsewhere mints nothing.
  const design = await f.json('/api/designs', post({ design: box('Ship two cargo') }, alice.token));
  await f.json('/api/manifest/items', post({ design_id: design.id, add: 3, ship: 2 }, alice.token));
  const unlinked = await f.json('/api/auth/identities/fake', { method: 'DELETE', token: alice.token });
  assert.deepEqual(unlinked.providers.map(({ provider }) => provider), ['fake2']);
  assert.deepEqual(unlinked.ships.map(({ number, pieces }) => [number, pieces]), [[1, 0], [2, 3], [3, 0]]);
  assert.equal((await link('fake', bob.token, { id: 'alice-gh' })).linked, 'fake');
  assert.deepEqual(await ships(bob.token), [1, 2, 3]);
  // A provider sign-up has three ships like a password account.
  await f.json('/api/auth/identities/fake', { method: 'DELETE', token: bob.token });
  const carol = await signInWith('fake', { id: 'alice-gh' }, 'Link Carol');
  assert.deepEqual(await ships(carol.token), [1, 2, 3]);
  const dave = await signInWith('fake', { id: 'dave-new' }, 'Link Dave');
  assert.deepEqual(await ships(dave.token), [1, 2, 3]);

  const world = await f.json('/api/world');
  assert.equal(world.players, 4);
  // Twelve ships exist; only one has anything in its hold, and only that one flies.
  assert.equal(world.ships.jezero, 1);

  // The owner's counters.
  await f.json('/api/admin/stats', {}, 401);
  await f.json('/api/admin/stats', { token: alice.token }, 401);
  const stats = await f.json('/api/admin/stats?hours=2', { headers: { Authorization: 'Bearer owner-secret-key' } });
  assert.deepEqual(stats.totals.accounts, { password: 2, fake: 2 });
  assert.deepEqual(stats.totals.ships, { 'password:1': 2, 'password:2': 2, 'password:3': 2, 'fake:1': 2, 'fake:2': 2, 'fake:3': 2 });
  assert.equal(stats.hours.length >= 1, true);
  assert.equal(stats.hours.reduce((n, h) => n + (h.accounts.password ?? 0), 0), 2);
});

test('each ship has its own destination, manifest, version and events', async (t) => {
  const f = await fixture(t);
  const { token } = await f.signup('Two Ships');
  const design = await f.json('/api/designs', post({ design: box('Per ship') }, token));
  assert.deepEqual(await f.json('/api/manifest?ship=4', { token }, 400), { error: 'Invalid ship' });

  const events = await f.eventStream(token);
  const reader = events.body.getReader();
  t.after(() => reader.cancel().catch(() => {}));
  let stream = '';
  const frame = async () => {
    while (!stream.includes('\n\n')) stream += Buffer.from((await reader.read()).value).toString();
    const at = stream.indexOf('\n\n'), next = stream.slice(0, at);
    stream = stream.slice(at + 2);
    return next;
  };
  assert.equal(await frame(), ': connected');

  const one = await f.json('/api/manifest/items', post({ design_id: design.id, add: 2 }, token));
  assert.equal(await frame(), 'event: manifest\ndata: {"ship":1,"version":1}');
  await f.json('/api/manifest', { method: 'PATCH', token, body: { mode: 'pallets', ship: 2 } });
  assert.equal(await frame(), 'event: manifest\ndata: {"ship":2,"version":1}');
  const two = await f.json('/api/manifest/items', post({ design_id: design.id, add: 5, slot: 3, ship: 2 }, token));
  assert.equal(await frame(), 'event: manifest\ndata: {"ship":2,"version":2}');
  assert.deepEqual([one.ship.number, one.mode, one.version, one.items[0].qty], [1, 'bay', 1, 2]);
  assert.deepEqual([two.ship.number, two.mode, two.version, two.items[0].qty, two.items[0].slot], [2, 'pallets', 2, 5, 3]);
  assert.deepEqual(await f.json('/api/manifest', { token }), one);
  assert.deepEqual(await f.json('/api/manifest?ship=2', { token }), two);
  await f.json('/api/manifest?ship=1', { method: 'POST', token, body: { ship: 2 } }, 404);
  await f.json('/api/manifest/items?ship=1', post({ design_id: design.id, add: 1, ship: 2 }, token), 400);
  const removed = await f.json(`/api/manifest/items/${design.id}?ship=2&slot=3`, { method: 'DELETE', token });
  assert.deepEqual([removed.items, removed.version], [[], 3]);
  assert.equal(await frame(), 'event: manifest\ndata: {"ship":2,"version":3}');
  assert.equal((await f.json('/api/manifest', { token })).version, 1);
  // Destinations are per ship; PATCH /api/me still sets ship 1 for the old client.
  assert.deepEqual((await f.json('/api/ships/2', { method: 'PATCH', token, body: { site: 'korolev' } })).site, 'korolev');
  assert.equal(await frame(), 'event: manifest\ndata: {"ship":2,"version":4}');
  assert.deepEqual((await f.json('/api/ships', { token })).ships.map(({ number, site }) => [number, site]), [[1, 'jezero'], [2, 'korolev'], [3, 'jezero']]);
  assert.equal((await f.json('/api/manifest?ship=2', { token })).ship.site, 'korolev');
  // The world counts ships with cargo: ship 1 here. Ship 2 was unloaded and ship 3 is empty.
  assert.deepEqual((await f.json('/api/world')).ships, { jezero: 1, korolev: 0 });
  await f.json('/api/ships/4', { method: 'PATCH', token, body: { site: 'korolev' } }, 400);
  // Piece caps are per ship.
  const tiny = await f.json('/api/designs', post({ design: box('Tiny per ship', [0.05, 0.05, 0.05]) }, token));
  await f.json('/api/manifest/items', post({ design_id: tiny.id, qty: 238 }, token));
  assert.equal((await f.json('/api/manifest/items', post({ design_id: tiny.id, add: 1 }, token), 409)).error, 'piece_limit');
  assert.equal((await f.json('/api/manifest/items', post({ design_id: tiny.id, add: 50, slot: 0, ship: 2 }, token))).fits, true);

  // MCP: the same tools with a ship number.
  const client = new Client({ name: 'ships-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(f.url() + '/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  const call = async (name, args) => data(await client.callTool({ name, arguments: args }));
  assert.equal((await call('manifest_get', { ship: 2 })).version, (await f.json('/api/manifest?ship=2', { token })).version);
  assert.equal((await call('manifest_get', {})).ship.number, 1);
  assert.equal((await call('manifest_add', { design_id: design.id, count: 1, slot: 1, ship: 2 })).ship.number, 2);
  assert.deepEqual(await call('site_choose', { site: 'korolev', ship: 1 }), {
    player: (await f.json('/api/me', { token })).player, ship: 1, site: 'korolev',
  });
  assert.deepEqual((await call('ships_list', {})).ships.map(({ number, site }) => [number, site]), [[1, 'korolev'], [2, 'korolev'], [3, 'jezero']]);
  const bad = await client.callTool({ name: 'manifest_get', arguments: { ship: 4 } });
  assert.equal(bad.isError, true);
});

test('published designs, the founder\'s included, load onto any ship and stay after unpublish or delete', async (t) => {
  const f = await fixture(t);
  const alice = await f.signup('Designer');
  const bob = await f.signup('Loader');
  const founder = (await f.json('/api/designs?published=1&limit=100')).designs
    .filter((d) => d.owner.name === 'FOUNDER' && d.mass_kg !== null).sort((a, b) => a.mass_kg - b.mass_kg)[0];
  assert.ok(founder);
  await f.json('/api/manifest/items', post({ design_id: founder.id, add: 1 }, bob.token));

  const secret = await f.json('/api/designs', post({ design: box('Private', [0.5, 0.5, 0.5]) }, alice.token));
  assert.deepEqual(await f.json('/api/manifest/items', post({ design_id: secret.id, add: 1 }, bob.token), 404), { error: 'Design not found' });
  const shared = await f.json('/api/designs', post({ design: box('Shared', [0.6, 0.6, 0.6]) }, alice.token));
  await f.json(`/api/designs/${shared.id}/publish`, post(undefined, alice.token));
  await f.json('/api/manifest/items', post({ design_id: shared.id, add: 2 }, bob.token));

  // Unpublished: Bob's copies stay and he can still change how many he carries.
  assert.equal((await f.json(`/api/designs/${shared.id}/unpublish`, post(undefined, alice.token))).published, false);
  await f.json(`/api/designs/${shared.id}/unpublish`, post(undefined, bob.token), 404);
  assert.equal((await f.json('/api/manifest/items', post({ design_id: shared.id, add: 1 }, bob.token))).items
    .find((item) => item.design_id === shared.id).qty, 3);
  // Deleted by its author: the copies stay on the ship and still pack.
  assert.equal((await f.request(`/api/designs/${shared.id}`, { method: 'DELETE', token: alice.token })).status, 204);
  const manifest = await f.json('/api/manifest', { token: bob.token });
  assert.equal(manifest.fits, true);
  assert.equal(manifest.items.find((item) => item.design_id === shared.id).name, 'Shared');
  await f.json(`/api/designs/${shared.id}`, {}, 404);
  await f.json(`/api/designs/${shared.id}`, { token: bob.token }, 404);
  assert.equal((await f.json(`/api/designs/${shared.id}`, { token: alice.token })).design.name, 'Shared');
  await f.json('/api/manifest/items', post({ design_id: shared.id, add: 1 }, bob.token));
  // Once Bob has unloaded every copy, the deleted design is gone for him too.
  await f.json(`/api/manifest/items/${shared.id}`, { method: 'DELETE', token: bob.token });
  await f.json('/api/manifest/items', post({ design_id: shared.id, add: 1 }, bob.token), 404);
  await f.json(`/api/designs/${shared.id}`, {}, 404);
});
