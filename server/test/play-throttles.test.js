// A signed-in caller's limits are its account's: players and agents behind one
// address do not use up each other's calls or reads. Anonymous callers are
// counted by address as before, and everything from an address, signed in or
// not, meets a backstop that only a flood reaches.
import assert from 'node:assert/strict';
import test from 'node:test';
import { BACKSTOP, makeLimits } from '../limits.js';
import { ACCOUNT, makeReadBudget, READ_BUDGET } from '../read-budget.js';
import { fixture } from './fixture.js';

process.env.ADF_WORLD = 'off';
const roomy = { rate_ms: 250, burst_ms: 100_000 };
const refused = (code, retryAfter) => (error) => {
  assert.deepEqual([error.message, error.retryAfter], [code, retryAfter]);
  return true;
};

test('call counts: each account at one address has its own, anonymous callers keep the address count, all of them meet one backstop', () => {
  let ms = 30_000;
  const rate = makeLimits(() => ms);
  const req = { ip: '198.51.100.60' };
  const players = Array.from({ length: 10 }, (_, i) => ({ id: 'p' + i }));
  // Alone on the address an account gets what it got before: 120 world reads a minute.
  for (let i = 0; i < 120; i++) rate('worldRead', req, players[0]);
  assert.throws(() => rate('worldRead', req, players[0]), refused('rate_limit', 30));
  // Hammering past its own count spends nothing of the address's backstop.
  for (let i = 0; i < 5000; i++) assert.throws(() => rate('worldRead', req, players[0]));
  // Six more accounts and an anonymous reader at the same address are untouched by the first.
  for (const player of players.slice(1, 7)) for (let i = 0; i < 120; i++) rate('worldRead', req, player);
  for (let i = 0; i < 120; i++) rate('worldRead', req);
  assert.throws(() => rate('worldRead', req), refused('rate_limit', 30));
  // That is eight accounts' worth from one address, anonymous reads included: the backstop. A fresh account waits too.
  assert.equal(BACKSTOP, 8);
  ms += 15_000;
  assert.throws(() => rate('worldRead', req, players[7]), refused('rate_limit', 15));
  // Another address is not affected, and the next minute starts afresh.
  rate('worldRead', { ip: '198.51.100.61' }, players[8]);
  ms += 15_000;
  rate('worldRead', req, players[7]);
});

test('the backstop of each count is eight accounts\' worth, never below the old address number', () => {
  // [kind, per account, the most from one address with every caller signed in]
  const expected = [['account', 30, 240], ['ticket', 30, 240], ['write', 60, 480], ['preview', 60, 480], ['mcp', 90, 720],
    ['mcpPost', 300, 2400], ['worldWrite', 60, 480], ['worldRead', 120, 960]];
  for (const [kind, each, all] of expected) {
    const rate = makeLimits(() => 0), req = { ip: '203.0.113.9' };
    let made = 0;
    for (let n = 0; n < 20; n++) {
      const who = { id: kind + n };
      for (let i = 0; i < each; i++) {
        try { rate(kind, req, who); made++; } catch { break; }
      }
    }
    assert.equal(made, all, kind);
  }
});

test('call counts read the clock once: a call at the end of a window is refused with the wait of that window', () => {
  const times = [];
  let last = 59_000;
  const rate = makeLimits(() => (last = times.shift() ?? last));
  const req = { ip: '198.51.100.62' }, who = { id: 'edge' };
  for (let i = 0; i < 120; i++) rate('worldRead', req, who);
  // The clock turns over between two looks at it.
  times.push(59_999, 60_000, 60_000, 60_000, 60_000, 60_000);
  assert.throws(() => rate('worldRead', req, who), refused('rate_limit', 1));
});

test('read budget: accounts have their own, anonymous callers share the address\'s, everything shares the backstop', () => {
  // The clock stands still: nothing refills, and each read is charged what it is told it took. The server has plenty.
  const reads = makeReadBudget({ clock: () => 0, now: () => 0, ceiling: {}, limits: { server: roomy } });
  const ip = '198.51.100.70';
  const as = (id) => ({ ip, ...(id && { [ACCOUNT]: id }) });
  const read = (req, ms, handshake = false) => reads.run(req, () => {}, undefined, ms, { handshake });
  assert.deepEqual([READ_BUDGET.group.rate_ms, READ_BUDGET.backstop.rate_ms, READ_BUDGET.backstop.burst_ms], [50, 125, 1250]);
  // One account overdraws its own 500 ms by one read: it waits 250 / 50 = 5 s.
  read(as('a'), 300);
  read(as('a'), 450);
  assert.throws(() => read(as('a'), 1), refused('read_budget', 5));
  // Another account and an anonymous reader still read. The backstop holds 1250 - 750 - 10 - 300 = 190.
  read(as('b'), 10);
  read(as(), 300);
  // One more read takes the backstop to -300: then everyone at the address waits 300 / 125 = 2.4 s, the first account its own 5.
  read(as('c'), 490);
  assert.throws(() => read(as('d'), 1), refused('read_budget', 3));
  assert.throws(() => read(as(), 1), refused('read_budget', 3));
  assert.throws(() => read(as('a'), 1), refused('read_budget', 5));
  // A handshake is not refused for either, and takes only what the caller has in hand.
  read(as('d'), 5, true);
  assert.throws(() => read(as('d'), 1), refused('read_budget', 3));
  // Another address is not affected.
  read({ ip: '198.51.100.71', [ACCOUNT]: 'e' }, 10);
});

test('a handshake is still refused when the whole server is overloaded', () => {
  const reads = makeReadBudget({ clock: () => 0, now: () => 0, ceiling: {},
    limits: { server: { rate_ms: 0, burst_ms: 1 }, floor: { rate_ms: 0, burst_ms: 0, least_ms: 0 } } });
  reads.run({ ip: '192.0.2.1' }, () => {}, undefined, 2);
  assert.throws(() => reads.run({ ip: '192.0.2.2', [ACCOUNT]: 'agent' }, () => {}, undefined, 0, { handshake: true }),
    (error) => error.status === 503 && error.message === 'overloaded');
});

test('read budget: a bucket that never refills gives the longest wait, not NaN', () => {
  const reads = makeReadBudget({ clock: () => 0, now: () => 0, ceiling: {}, limits: { group: { rate_ms: 0, burst_ms: 10 }, backstop: { rate_ms: 10, burst_ms: 20 } } });
  reads.run({ ip: '192.0.2.5' }, () => {}, undefined, 10);
  // The address's own bucket is at exactly zero and never refills; the backstop has 10 left.
  assert.throws(() => reads.run({ ip: '192.0.2.5' }, () => {}), refused('read_budget', 3600));
  // An account's bucket at zero that never refills: the same.
  reads.run({ ip: '192.0.2.6', [ACCOUNT]: 'x' }, () => {}, undefined, 10);
  assert.throws(() => reads.run({ ip: '192.0.2.6', [ACCOUNT]: 'x' }, () => {}), refused('read_budget', 3600));
});

test('read budget: an account whose own bucket and address backstop are both spent is told the longer wait', () => {
  const reads = makeReadBudget({ clock: () => 0, now: () => 0, ceiling: {},
    limits: { group: { rate_ms: 50, burst_ms: 100 }, backstop: { rate_ms: 50, burst_ms: 200 }, server: roomy } });
  const as = (id) => ({ ip: '192.0.2.7', [ACCOUNT]: id });
  // x overdraws its own 100 by 40 (0.8 s), leaving the backstop 60; y takes the backstop to -200 (4 s).
  reads.run(as('x'), () => {}, undefined, 140);
  reads.run(as('y'), () => {}, undefined, 260);
  assert.throws(() => reads.run(as('x'), () => {}), refused('read_budget', 4));
  assert.throws(() => reads.run(as('z'), () => {}), refused('read_budget', 4));
});

test('read budget: inside an IPv6 /48 whose backstop is spent, a signed-in caller in another /64 keeps that /64\'s floor', () => {
  const reads = makeReadBudget({ clock: () => 0, now: () => 0, ceiling: {}, limits: { server: roomy } });
  const read = (ip, id, ms = 1) => reads.run({ ip, [ACCOUNT]: id }, () => {}, undefined, ms);
  for (const id of ['f1', 'f2', 'f3']) read('2001:db8:5:1::1', id, 490);
  // The /48's backstop is at 1250 - 1470 = -220. Over IPv4 a fresh account would wait; in its own /64 it does not.
  read('2001:db8:5:2::1', 'neighbour');
  read('198.51.100.90', 'v4', 1250);
  assert.throws(() => read('198.51.100.90', 'v4b'), { message: 'read_budget' });
  assert.equal(reads.stats().subnet_reads, 1);
});

test('the backstop is derived from the group when not given, and never below it', () => {
  const big = { rate_ms: 5000, burst_ms: 50000 };
  const reads = makeReadBudget({ clock: () => 0, now: () => 0, ceiling: {}, limits: { group: big, server: big } });
  // Two accounts at one address each read their whole group's worth.
  for (const id of ['a', 'b']) reads.run({ ip: '192.0.2.9', [ACCOUNT]: id }, () => {}, undefined, 49_999);
  const low = makeReadBudget({ clock: () => 0, now: () => 0, ceiling: {}, limits: { group: big, server: big, backstop: { rate_ms: 1, burst_ms: 10 } } });
  low.run({ ip: '192.0.2.9', [ACCOUNT]: 'a' }, () => {}, undefined, 49_999);
  low.run({ ip: '192.0.2.9', [ACCOUNT]: 'a' }, () => {});
});

test('MCP: a signed-in agent connects with its read budget spent; another account reads; an overloaded server refuses the handshake', { timeout: 60000 }, async (t) => {
  // Each look at this clock moves it 1 ms: every read (run() looks before and after) costs exactly 1 ms however
  // loaded the host is. (A POST with a tool in it is two reads: building the server, then the tool.)
  let ticks = 0;
  const f = await fixture(t, { env: { ADF_TRUST_PROXY: 'loopback' }, readBudget: makeReadBudget({ clock: () => ++ticks,
    limits: { group: { rate_ms: 0, burst_ms: 4 }, backstop: { rate_ms: 0, burst_ms: 1e7 } } }) });
  const ip = '198.51.100.80';
  const mcp = (server, body, token) => server.request('/mcp', { method: 'POST', body, token,
    headers: { Accept: 'application/json, text/event-stream', 'X-Forwarded-For': ip } });
  const call = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
  const keyFor = async (server, name) => {
    const { token } = await server.signup(name);
    return (await server.json('/api/auth/keys', { method: 'POST', body: {}, token }, 201)).secret;
  };
  const busy = await keyFor(f, 'Busy Agent'), other = await keyFor(f, 'Other Agent');
  // The busy agent reads until its budget is gone (it never refills in this test): its wait is "never", the cap.
  const errors = [];
  for (let i = 0; i < 3; i++) errors.push((await (await mcp(f, call(1, 'design_list'), busy)).json()).result.structuredContent?.error);
  assert.deepEqual(errors, [undefined, undefined, 'read_budget']);
  const spent = await mcp(f, call(1, 'design_list'), busy);
  assert.equal(spent.headers.get('retry-after'), '3600');
  // It may still connect and learn the tools, however the call is packed.
  for (const body of [init, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { jsonrpc: '2.0', id: 3, method: 'ping' }]) {
    const reply = await (await mcp(f, body, busy)).json();
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  }
  // Another account at the same address reads as usual.
  const theirs = await (await mcp(f, call(1, 'design_list'), other)).json();
  assert.ok(!theirs.result.isError, theirs.result.content[0].text);
  // An anonymous caller is still counted by address: once the address is spent, even its handshake is refused.
  for (let i = 0; i < 4; i++) assert.equal((await (await mcp(f, init)).json()).error, undefined);
  assert.equal((await (await mcp(f, init)).json()).error.message, 'read_budget');

  // A server with nothing left refuses a signed-in agent's handshake as overloaded.
  const g = await fixture(t, { env: { ADF_TRUST_PROXY: 'loopback' },
    readBudget: makeReadBudget({ limits: { server: { rate_ms: 0, burst_ms: 0 }, floor: { rate_ms: 0, burst_ms: 0, least_ms: 0 } } }) });
  const key = await keyFor(g, 'Late Agent');
  const late = await (await mcp(g, init, key)).json();
  assert.equal(late.error?.message, 'overloaded');
});

test('HTTP world reads count a signed-in reader by account; a stale token reads as an anonymous visitor', { timeout: 60000 }, async (t) => {
  delete process.env.ADF_WORLD;
  t.after(() => { process.env.ADF_WORLD = 'off'; });
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  const f = await fixture(t, { env: { ADF_TRUST_PROXY: 'loopback' }, worldProviders: new Map([['jezero', flat], ['korolev', flat]]) });
  const get = async (route, token, ip = '100.64.9.9') => {
    const res = await f.request(route, { token, headers: { 'X-Forwarded-For': ip } });
    await res.arrayBuffer();
    return res;
  };
  const things = '/api/sites/jezero/things?x=0&z=0&radius_m=32';
  const one = await f.signup('Reader One'), two = await f.signup('Reader Two'), gone = await f.signup('Reader Gone');
  await f.request('/api/auth/signout', { method: 'POST', token: gone.token });
  // The counts a minute are of the server's clock: stopped here, so that the minute cannot turn over mid-test.
  const frozen = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: frozen });
  const rest = 60 - Math.floor(frozen / 1000) % 60;

  for (let i = 0; i < 120; i++) assert.equal((await get(things, one.token)).status, 200);
  const over = await get(things, one.token);
  assert.equal(over.status, 429);
  assert.equal(over.headers.get('retry-after'), String(rest));
  // The second player, and an anonymous visitor, at the same address are untouched.
  assert.equal((await get(things, two.token)).status, 200);
  assert.equal((await get(things)).status, 200);
  // A machine read is identified before it is counted: the second player's 119 more reach its own 120.
  for (let i = 0; i < 119; i++) assert.notEqual((await get('/api/machines/nothing-here', two.token)).status, 429);
  assert.equal((await get('/api/machines/nothing-here', two.token)).status, 429);
  assert.notEqual((await get('/api/machines/nothing-here')).status, 429);

  // A revoked, unknown or malformed token on a public read is an anonymous visitor: answered, and counted by address.
  const stale = [gone.token, 'adft_' + 'x'.repeat(43), 'not-a-token'];
  const publicReads = ['/api/sites/jezero/snapshot', '/api/sites/jezero/placements', '/api/sites/jezero/tiles?x=0&z=0&radius_m=32',
    '/api/sites/jezero/changes?since=0', '/api/sites/jezero/scan?x=0&z=0&count=1&spacing_m=1', things,
    '/api/sites/jezero/land?x=0&z=0&radius_m=32', '/api/sites/jezero/events'];
  for (const token of stale) for (const route of publicReads) {
    const { status } = await get(route, token, '100.64.9.20');
    assert.ok(status !== 401 && status < 500, `${route}: ${status}`);
  }
  const ip = '100.64.9.21';
  for (const token of stale) assert.equal((await get(things, token, ip)).status, 200);
  for (let i = 0; i < 117; i++) assert.equal((await get(things, undefined, ip)).status, 200);
  assert.equal((await get(things, stale[1], ip)).status, 429);
  // A machine's state has fields for its owner only: a bad token is refused there, but counted against the address first.
  const machineIp = '100.64.9.22';
  for (let i = 0; i < 120; i++) assert.equal((await get('/api/machines/nothing-here', stale[i % 3], machineIp)).status, 401);
  assert.equal((await get('/api/machines/nothing-here', stale[0], machineIp)).status, 429);
  assert.equal((await get('/api/machines/nothing-here', undefined, machineIp)).status, 429);
});
