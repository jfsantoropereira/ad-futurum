// One budget of the server's time for public reads, HTTP and MCP alike.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import test from 'node:test';
import { makeReadBudget, READ_CEILING } from '../read-budget.js';
import { fixture } from './fixture.js';

// A tool reply's JSON: a refusal's data, or the text a reply is sent as.
const data = (reply) => reply.structuredContent ?? JSON.parse(reply.content[0].text);

test('the read budget charges the time a read takes, per address group and for the whole server', () => {
  let clock = 0;
  const none = { rate_ms: 0, burst_ms: 0 };
  const budget = makeReadBudget({ clock: () => clock, limits: { group: { rate_ms: 1, burst_ms: 100 }, floor: none, subnet: none, server: { rate_ms: 2, burst_ms: 200 } } });
  const work = (ms) => () => { clock += ms; return ms; };
  const a = { ip: '203.0.113.7' }, b = { ip: '2001:db8:1:2::5' }, b2 = { ip: '2001:db8:1:ff00::ffff' }, c = { ip: '198.51.100.1' };
  // Cheap reads cost next to nothing; one costly read may overdraw, the next is refused.
  for (let i = 0; i < 1000; i++) budget.run(a, work(0.001));
  assert.equal(budget.run(a, work(99)), 99);
  budget.run(a, work(5));
  assert.throws(() => budget.run(a, work(1)), (error) => error.status === 429 && error.message === 'read_budget' && error.retryAfter >= 1);
  // Another group is not held back, and an IPv6 /48 is one group however many /64s it has.
  budget.run(b, work(60));
  budget.run(b2, work(60));
  assert.throws(() => budget.run(b, work(1)), { message: 'read_budget' });
  // The server's own budget is spent: with no floor, everyone waits.
  assert.throws(() => budget.run(c, work(1)), (error) => error.status === 503 && error.message === 'overloaded');
  // Both refill with time.
  clock += 30000;
  assert.equal(budget.run(a, work(1)), 1);
  assert.equal(budget.run(c, work(1)), 1);
  // A read that throws is charged too.
  assert.throws(() => budget.run(c, () => { clock += 200; throw new Error('bad'); }), /bad/);
  assert.throws(() => budget.run(c, work(1)), { message: 'read_budget' });
});

test('when callers together empty the server\'s budget, each group keeps a floor and cheap reads go on', () => {
  let clock = 0;
  const limits = { group: { rate_ms: 50, burst_ms: 500 }, floor: { rate_ms: 5, burst_ms: 50 }, server: { rate_ms: 250, burst_ms: 1000 } };
  const budget = makeReadBudget({ clock: () => clock, limits });
  const work = (ms) => () => { clock += ms; return ms; };
  // One group alone cannot empty the server: it is refused at its own share, a fifth of the server's rate.
  const hog = { ip: '203.0.113.1' };
  let spent = 0;
  for (let i = 0; i < 10000; i++) { try { spent += budget.run(hog, work(1)); } catch (error) { assert.equal(error.message, 'read_budget'); clock += 1; } }
  assert.ok(spent < 1100, 'one group took ' + spent + ' ms in about ten seconds');
  assert.ok(budget.stats().server_ms > 0);
  // Ten groups together do. They are then refused; a visitor who has asked for nothing still gets
  // cheap reads from its floor, and a costly one once before it too must wait.
  const hogs = Array.from({ length: 10 }, (_, i) => ({ ip: '203.0.113.' + (i + 10) }));
  const drain = () => { for (const each of hogs) { try { budget.run(each, work(2)); } catch { /* refused */ } } };
  for (let i = 0; i < 2000; i++) drain();
  assert.ok(budget.stats().server_ms <= 0);
  const visitor = { ip: '198.51.100.7' };
  for (let i = 0; i < 100; i++) { drain(); assert.equal(budget.run(visitor, work(0.05)), 0.05); }
  const heavy = { ip: '198.51.100.8' };
  budget.run(heavy, work(60));
  assert.throws(() => budget.run(heavy, work(1)), (error) => error.status === 503 && error.message === 'overloaded');
  assert.ok(budget.stats().floor_reads >= 101);
  // The debt is bounded: two seconds after the flood stops everyone is served again.
  clock += 5000;
  budget.run(heavy, work(1));
});

test('a ceiling a second is shared out: a refused read uses none of it, and one group takes a quarter at most', () => {
  let ms = 0;
  const budget = makeReadBudget({ clock: () => 0, now: () => ms, ceiling: { scan: 40 }, limits: { group: { rate_ms: 0, burst_ms: 1 } } });
  const run = (ip) => { try { budget.run({ ip }, () => {}, 'scan'); return 'ok'; } catch (error) { return error.status + ' ' + error.message; } };
  // 110 /64s of one /56 are one group: ten reads this second, then 429 for them alone.
  const flood = Array.from({ length: 170 }, (_, i) => run(`2001:db8:5:${(i % 110).toString(16)}::1`));
  assert.equal(flood.filter((r) => r === 'ok').length, 10);
  assert.equal(flood.at(-1), '429 read_budget');
  for (let i = 0; i < 3; i++) assert.equal(run('192.0.2.' + i), 'ok', 'others are not held back');
  // A caller whose own budget is spent is refused before it is counted.
  const spent = { ip: '198.51.100.9' };
  budget.spend(spent, 5);
  for (let i = 0; i < 100; i++) assert.equal(run(spent.ip), '429 read_budget');
  for (let i = 3; i < 6; i++) assert.equal(run('192.0.2.' + i), 'ok');
  // Four groups and more can still fill the ceiling. That refuses them (503 until the next second) and
  // nobody who has had less than the twentieth every group keeps: two scans a second here.
  const crowd = [];
  for (let g = 0; g < 4; g++) for (let i = 0; i < 10; i++) crowd.push(run('203.0.113.' + g));
  assert.deepEqual([crowd.filter((r) => r === 'ok').length, crowd.filter((r) => r === '503 overloaded').length], [26, 14]);
  assert.deepEqual([0, 1, 2].map(() => run('192.0.2.99')), ['ok', 'ok', '503 overloaded']);
  assert.equal(run('192.0.2.98'), 'ok');
  ms += 1000;
  assert.equal(run('192.0.2.99'), 'ok');
  // Reads from the database have no ceiling at all.
  for (let i = 0; i < 5000; i++) budget.run({ ip: '192.0.2.200' }, () => {}, 'design');
});

test('the mineral assay is given sixty times a second at most, to all readers together', () => {
  assert.equal(READ_CEILING.minerals, 60);
  const budget = makeReadBudget({ clock: () => 0, now: () => 0 });
  // Four groups, a quarter each: the server's own ceiling, as it runs.
  let given = 0;
  for (let i = 0; i < 100; i++) for (let g = 0; g < 4; g++) {
    try { budget.run({ ip: '203.0.113.' + g }, () => {}, 'minerals'); given++; } catch (error) { assert.ok(['read_budget', 'overloaded'].includes(error.message), error.message); }
  }
  assert.equal(given, 60);
});

test('the floors are one pool taken in turn: all readers together get the server\'s rate, however many groups there are', () => {
  // A flood as the round 3 review ran it: every group reads as fast as it is answered, on one thread, 0.65 ms a
  // read (a 150-part design validated) or 5 ms (the dearest design there is). Each second a visitor from a fresh
  // address makes three cheap reads, and twenty people behind one carrier address read 8 ms between them.
  for (const [groups, cost, settled, seconds] of [[16, 0.65, 0, 15], [100, 0.65, 0, 15], [300, 0.65, 0, 15], [3000, 0.65, 20, 25], [300, 5, 8, 25]]) {
    let clock = 0;
    const budget = makeReadBudget({ clock: () => clock });
    const flood = Array.from({ length: groups }, (_, i) => ({ ip: `203.${i >> 16}.${(i >> 8) & 255}.${i & 255}` }));
    const honest = [], carrier = [];
    for (let i = 0, visit = 0; clock < seconds * 1000; i++) {
      try { budget.run(flood[i % groups], () => { clock += cost; }); } catch { clock += 0.05; }
      if (clock < visit * 1000) continue;
      const served = (ip, costs) => costs.filter((ms) => { try { budget.run({ ip }, () => { clock += ms; }); return true; } catch { return false; } }).length;
      honest.push(served(`192.0.${visit >> 8}.${visit & 255}`, [0.05, 0.03, 0.03]));
      if (groups === 16) carrier.push(served('100.64.7.7', Array(16).fill(0.5)));
      visit++;
    }
    const { charged_ms, floor_reads, server_ms } = budget.stats();
    // The server's 250 ms a second, its second in hand, and the two seconds the floors may take it below zero: nothing more.
    assert.ok(charged_ms <= 250 * seconds + 3000 + 5, `${groups} groups took ${Math.round(charged_ms / seconds)} ms a second`);
    assert.ok(floor_reads > 0 && server_ms > -2006, 'the debt is bounded: ' + server_ms);
    // The visitor is answered all through. (With the dearest reads, or three thousand groups, once each group has
    // had its first: a read is charged when it is done, so the groups' first reads together are seconds of the
    // thread, and until the floors' bound is left behind they are first come, first served.)
    assert.deepEqual(honest.slice(settled).filter((reads) => reads < 3), [], `${groups} groups: visits ${honest.join('')}`);
    // Up to twenty groups, each keeps the whole 10 ms a second a busy carrier address needs.
    assert.deepEqual(carrier.filter((reads) => reads < 16), [], 'carrier address: ' + carrier.join());
  }
});

test('a flood that stands down and comes back together gains nothing, and a visitor has a visit\'s worth in hand', () => {
  // Three hundred groups read flat out for two seconds, stand down for three, and again, for half a minute.
  // Each second a visitor from a fresh address reads a list of a hundred designs, a design and its stats.
  let clock = 0;
  const budget = makeReadBudget({ clock: () => clock });
  const flood = Array.from({ length: 300 }, (_, i) => ({ ip: `203.0.${i >> 8}.${i & 255}` })), visits = [];
  for (let i = 0, visit = 0; clock < 30000; i++) {
    if (clock % 5000 >= 2000) clock += 1;
    else { try { budget.run(flood[i % 300], () => { clock += 0.65; }); } catch { clock += 0.05; } }
    if (clock < visit * 1000) continue;
    const ip = `192.0.2.${visit++}`;
    visits.push([0.45, 0.11, 0.09].filter((ms) => { try { budget.run({ ip }, () => { clock += ms; }); return true; } catch { return false; } }).length);
  }
  const { charged_ms, server_ms } = budget.stats();
  assert.ok(charged_ms <= 250 * 30 + 3000 + 5 && server_ms > -2006, `the pulses took ${Math.round(charged_ms / 30)} ms a second`);
  assert.deepEqual(visits.filter((reads) => reads < 3), [], 'visits ' + visits.join(''));
  // With the flood in full flow and the bucket settled (half a minute on), a newcomer's share is under a
  // millisecond a second, and it still holds a few milliseconds: a list that happens to cost 2 ms does not cost
  // it the rest of its visit.
  for (let i = 0; clock < 70000; i++) { try { budget.run(flood[i % 300], () => { clock += 0.65; }); } catch { clock += 0.05; } }
  assert.ok(budget.stats().server_ms > -400, 'settled at ' + budget.stats().server_ms);
  const late = { ip: '192.0.2.200' };
  for (const ms of [2, 0.11, 0.09]) budget.run(late, () => { clock += ms; });
});

test('inside an IPv6 /48 each /64 keeps a floor: one subscriber cannot spend the reads of its neighbours', () => {
  let clock = 0;
  const budget = makeReadBudget({ clock: () => clock });
  const read = (ip, ms) => { try { budget.run({ ip }, () => { clock += ms; }); return 'ok'; } catch (error) { clock += 0.05; return error.status + ' ' + error.message; } };
  // One /64 validates in a loop for 15 s. Its /48 is one group, and that group's budget is spent all the while.
  const looper = '2804:14c:5b:1::bad', seen = { ok: 0, refused: 0 }, neighbours = [];
  for (let second = 0; clock < 15000;) {
    seen[read(looper, 1.2) === 'ok' ? 'ok' : 'refused']++;
    if (clock >= second * 1000 + 3000) {
      // A neighbour on its own /64 opens the site: a list, a machine page, a ground page, placements.
      const ip = `2804:14c:5b:${(0x300 + second).toString(16)}::1`;
      neighbours.push([0.05, 1.3, 2, 0.02].map((ms) => read(ip, ms)).join());
      second++;
    }
  }
  assert.deepEqual([...new Set(neighbours)], ['ok,ok,ok,ok'], 'neighbours: ' + neighbours);
  assert.ok(neighbours.length >= 10 && seen.refused > seen.ok);
  // The looper itself is refused as its own to wait out, and got no more than the group's share and its floor.
  assert.equal(read(looper, 1), '429 read_budget');
  const { charged_ms, subnet_reads } = budget.stats();
  assert.ok(subnet_reads > 0 && charged_ms <= 50 * 15 + 500 + 500 + 5, 'the /48 took ' + Math.round(charged_ms) + ' ms in 15 s');
  // Any number of /64s in one /48 are still one group: 2,000 of them reading together get the same.
  clock += 60000;
  const before = budget.stats().charged_ms, from = clock;
  for (let i = 0; clock < from + 5000; i++) read(`2804:14c:5b:${(0x1000 + i % 2000).toString(16)}::1`, 0.65);
  const took = budget.stats().charged_ms - before;
  assert.ok(took <= 50 * 5 + 500 + 500 + 5, '2,000 /64s took ' + Math.round(took) + ' ms in 5 s');
  // Behind one IPv4 address nobody can be told apart: the address has its budget and no more.
  for (let i = 0; i < 1000; i++) read('100.64.7.7', 1);
  assert.equal(read('100.64.7.7', 0.01), '429 read_budget');
  // Work that is charged without being asked for first (a write over MCP) refuses nobody and takes no bucket below zero.
  const writer = { ip: '198.51.100.77' };
  for (let i = 0; i < 1000; i++) budget.spend(writer, 5);
  assert.ok(budget.stats().server_ms > -2001);
  assert.equal(read('198.51.100.78', 0.01), 'ok');
});

test('HTTP and MCP reads draw on the same budget, and public scans are bounded', { timeout: 60000 }, async (t) => {
  delete process.env.ADF_WORLD;
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  let clock = 0;
  const readBudget = makeReadBudget({ clock: () => clock, limits: { group: { rate_ms: 0, burst_ms: 30 }, server: { rate_ms: 0, burst_ms: 1e9 } } });
  const server = await fixture(t, { worldProviders: new Map([['jezero', flat], ['korolev', flat]]), readBudget });
  const client = new Client({ name: 'budget-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url() + '/mcp')));
  t.after(() => client.close());
  const scanOver = async (args) => (await client.callTool({ name: 'terrain_scan', arguments: args }));
  // The public limits: 33 a side at 0.25 m, 15 wider.
  assert.equal((await server.json('/api/sites/jezero/scan?x=0&z=0&count=33&spacing_m=0.25')).cells.length, 33 * 33);
  await server.json('/api/sites/jezero/scan?x=0&z=0&count=34&spacing_m=0.25', {}, 400);
  await server.json('/api/sites/jezero/scan?x=0&z=0&count=16&spacing_m=1', {}, 400);
  const lattice = await server.json('/api/sites/jezero/scan?x=0.1&z=0&count=3&spacing_m=0.6');
  assert.deepEqual([lattice.origin, lattice.spacing_m], [[-0.5, -0.5], 0.5]);
  const over = await scanOver({ site: 'jezero', pos: [0, 0], count: 41, spacing_m: 4 });
  assert.ok(over.isError && data(over).error === 'bad_input');
  // Every read now costs 10 ms of this budget's clock, by either way in.
  const scan = readBudget.run;
  readBudget.run = (req, fn, kind) => scan(req, () => { clock += 10; return fn(); }, kind);
  const http = () => fetch(server.url() + '/api/sites/jezero/scan?x=0&z=0&count=3&spacing_m=1');
  assert.equal((await http()).status, 200);
  const viaMcp = await scanOver({ site: 'jezero', pos: [0, 0], count: 3, spacing_m: 1 });
  assert.ok(!viaMcp.isError, viaMcp.content[0].text);
  // Two reads and the MCP request itself have spent 30 ms: both ways in are refused alike.
  const refused = await http();
  assert.equal(refused.status, 429);
  assert.deepEqual(await refused.json(), { error: 'read_budget' });
  assert.ok(Number(refused.headers.get('retry-after')) >= 1);
  const mcpRefused = await fetch(server.url() + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  // Over MCP the refusal is an answer an agent can read, with the code and the wait, not a failed POST.
  assert.equal(mcpRefused.status, 200);
  assert.ok(Number(mcpRefused.headers.get('retry-after')) >= 1);
  const refusedBody = await mcpRefused.json();
  assert.deepEqual([refusedBody.id, refusedBody.error.message, refusedBody.error.data.retry_after_s >= 1], [1, 'read_budget', true]);
  const toolRefused = await client.callTool({ name: 'terrain_scan', arguments: { site: 'jezero', pos: [0, 0], count: 3, spacing_m: 1 } });
  assert.equal(toolRefused.isError, true);
  assert.equal(data(toolRefused).error, 'read_budget');
  assert.match(toolRefused.content[0].text, /^read_budget: retry after \d+ s/);
  // The placements route is a read too.
  assert.equal((await fetch(server.url() + '/api/sites/jezero/placements')).status, 429);
});
