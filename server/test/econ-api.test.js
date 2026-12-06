// The economy's reads over HTTP and MCP, on a whole server: the routes and tools
// exist, answer with the handlers' codes, are counted and charged like the
// world's reads, and are gone with ADF_WORLD=off.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import test from 'node:test';
import { mountApi, sendError } from '../api.js';
import { makeKey } from '../auth.js';
import { ApiError } from '../input.js';
import { makeMarketRuntime } from '../econ/market.js';
import { makeReadBudget } from '../read-budget.js';
import { fixture, root } from './fixture.js';
import { harness, make } from './world-fixture.js';
import { legacyMarketRules } from './market-rules-fixture.js';

// A tool reply's JSON: a refusal's data, or the text a reply is sent as.
const data = (reply) => reply.structuredContent ?? JSON.parse(reply.content[0].text);

const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
const providers = () => new Map([['jezero', flat], ['korolev', flat]]);
const TOOLS = ['site_energy', 'machine_energy', 'machine_recharges', 'site_balances', 'site_leaderboard', 'balance_get', 'site_ledger', 'site_gifts', 'site_books'];
const WRITES = ['pay', 'give', 'gift_accept', 'gift_decline'];

async function mcp(t, url, token) {
  const client = new Client({ name: 'econ-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), token && { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  return { names: tools.map(({ name }) => name), tools, instructions: client.getInstructions(), call: (name, args = {}) => client.callTool({ name, arguments: args }) };
}

test('the economy reads over HTTP and MCP: same handlers, same codes, on the read budget', { timeout: 60000 }, async (t) => {
  delete process.env.ADF_WORLD;
  let limitedTime;
  const wallClock = Date.now;
  t.mock.method(Date, 'now', () => limitedTime ?? wallClock());
  // A budget that notes what it is asked and can be made to refuse.
  // Generous in time and with no ceiling a second, so neither a loaded host nor the burst that
  // reaches the per-minute limit below spends it: this test is about the codes, not the cost.
  const real = makeReadBudget({ ceiling: {}, limits: { group: { rate_ms: 5000, burst_ms: 50000 }, server: { rate_ms: 5000, burst_ms: 50000 } } }), asked = [];
  let spent = false;
  const readBudget = { ...real, run(req, fn, kind) {
    asked.push(kind);
    if (spent) throw Object.assign(new ApiError(429, 'read_budget'), { retryAfter: 7 });
    return real.run(req, fn, kind);
  } };
  const server = await fixture(t, { worldProviders: providers(), readBudget });
  const { token, player } = await server.signup('READER');
  const layout = JSON.parse(readFileSync(new URL('../../content/season0/site-jezero.json', import.meta.url), 'utf8'));
  const id = `season0-jezero-machine-${layout.machines[0].key}`;
  // Seeding takes several scheduler turns. Wait for the machine this test needs.
  const readyBy = performance.now() + 30000;
  const machineRoute = `/api/machines/${id}`;
  let seeded = await server.request(machineRoute);
  while (seeded.status === 404 && performance.now() < readyBy) {
    await seeded.arrayBuffer();
    await new Promise((resolve) => setTimeout(resolve, 500));
    seeded = await server.request(machineRoute);
  }
  const row = await seeded.json();
  assert.equal(seeded.status, 200, JSON.stringify(row));
  const founder = row.thing.owner.id;

  // A site's energy by sol. The exhibit is metered like anyone.
  asked.length = 0;
  const site = await server.json('/api/sites/jezero/energy');
  assert.deepEqual(asked, ['energy']);
  assert.deepEqual(Object.keys(site), ['site', 'time', 'sol', 'local_solar_hour', 'sols', 'after']);
  assert.ok(site.site === 'jezero' && Number.isSafeInteger(site.time) && Number.isSafeInteger(site.sol) && site.after === null);
  assert.ok(site.sols.length >= 1 && site.sols[0].sol === site.sol && site.sols[0].open === true, 'the present sol, with what is not settled');
  for (const day of site.sols) {
    assert.deepEqual(Object.keys(day), ['sol', 'open', 'generated_J', 'stored_J', 'lost_J', 'curtailed_J', 'used_J', 'kinds']);
    for (const { J, ms } of Object.values(day.kinds)) assert.ok(Number.isFinite(J) && Number.isSafeInteger(ms));
  }
  assert.ok(site.sols[0].generated_J > 0, 'the base generates');
  assert.deepEqual((await server.json(`/api/sites/jezero/energy?after=${site.sol}`)).sols.filter(({ sol }) => sol >= site.sol), []);
  assert.equal((await server.request('/api/sites/jezero/energy')).headers.get('cache-control'), 'no-store');

  // One thing's energy and its recharges: a machine the world holds, whether or not the meter has heard of it yet.
  const machine = await server.json(`/api/machines/${id}/energy`);
  assert.deepEqual(Object.keys(machine), ['id', 'site', 'time', 'sol', 'sols', 'after']);
  assert.ok(machine.id === id && machine.site === 'jezero' && Array.isArray(machine.sols));
  const recharges = await server.json(`/api/machines/${id}/recharges`);
  assert.deepEqual(Object.keys(recharges), ['id', 'time', 'recharges', 'after']);
  assert.ok(Array.isArray(recharges.recharges));

  // Accounts. Only FOUNDER has banks, and FOUNDER has no account.
  asked.length = 0;
  assert.deepEqual(await server.json('/api/sites/jezero/balances'), { site: 'jezero', time: (await server.json('/api/sites/jezero/balances')).time, count: 0, total_J: 0, total_mJ: 0, total_net_worth_J: 0, total_net_worth_mJ: 0, balances: [], after: null });
  const mine = await server.json('/api/balances/me', { token });
  assert.deepEqual(mine.owner, { id: player.id, name: 'READER' });
  assert.deepEqual(mine.balances.map(({ site: s, balance_J, bank_J, title_J }) => [s, balance_J, bank_J, title_J]), [['jezero', 0, 0, 0], ['korolev', 0, 0, 0]]);
  assert.deepEqual((await server.json('/api/balances/' + player.id)).owner, mine.owner, 'public: no key is needed to read an account');
  assert.deepEqual(asked, ['balances', 'balances', 'balances', 'balances']);
  assert.deepEqual(await server.json('/api/balances/' + founder, {}, 404), { error: 'no_account' });

  // Refusals, with the handlers' own codes.
  for (const [route, status, error] of [['/api/sites/phobos/energy', 404, 'bad_site'], ['/api/sites/jezero/energy?after=soon', 400, 'bad_input'],
    ['/api/sites/jezero/energy?after=1&after=2', 400, 'bad_input'], ['/api/machines/nobody-here/energy', 404, 'not_found'],
    ['/api/machines/NOT%20AN%20ID/energy', 400, 'bad_input'], [`/api/machines/${id}/energy?after=-1`, 400, 'bad_input'],
    ['/api/machines/nobody-here/recharges', 404, 'not_found'], ['/api/sites/phobos/balances', 404, 'bad_site'],
    ['/api/sites/jezero/balances?after=not%20an%20id', 400, 'bad_input'], ['/api/balances/me', 401, 'auth_required'],
    ['/api/balances/00000000-0000-4000-8000-000000000000', 404, 'not_found']]) {
    assert.deepEqual(await server.json(route, {}, status), { error }, route);
  }
  // Nothing here is a write: the routes answer GET alone.
  assert.equal((await server.request('/api/sites/jezero/energy', { method: 'POST', token, body: {} })).status, 404);

  // MCP: the same reads, offered to anyone, answering what the routes answer.
  const signedIn = await mcp(t, server.url(), token), anonymous = await mcp(t, server.url());
  assert.match(anonymous.instructions, /Money on Mars is energy stored in players’ battery banks/);
  const quiet = data(await anonymous.call('site_energy', { site: 'jezero', owner: player.id }));
  assert.ok(quiet.local_solar_hour >= 0 && quiet.local_solar_hour < 24);
  assert.deepEqual(quiet.sols[0], { sol: quiet.sol, open: true, generated_J: 0, stored_J: 0, lost_J: 0, curtailed_J: 0, used_J: 0, kinds: {} });
  for (const name of TOOLS) assert.ok(signedIn.names.includes(name) && anonymous.names.includes(name), name);
  for (const name of WRITES) assert.ok(!signedIn.names.includes(name), name);
  assert.deepEqual(await server.json('/api/pay', { method: 'POST', token, body: {} }, 403), { error: 'founder_only' });
  asked.length = 0;
  assert.deepEqual(data(await anonymous.call('site_books', { site: 'jezero' })),
    await server.json('/api/sites/jezero/books'));
  const viaTool = data(await anonymous.call('site_energy', { site: 'jezero' }));
  assert.ok(asked.includes('energy'));
  assert.deepEqual(Object.keys(viaTool), Object.keys(site));
  assert.equal(viaTool.sols[0].sol, site.sol);
  assert.equal(data(await anonymous.call('machine_energy', { id })).site, 'jezero');
  assert.deepEqual(data(await anonymous.call('machine_recharges', { id })).recharges, recharges.recharges);
  assert.deepEqual(data(await anonymous.call('site_balances', { site: 'korolev' })).balances, []);
  assert.deepEqual(data(await signedIn.call('balance_get', { owner: 'me' })).owner, mine.owner);
  assert.deepEqual(data(await anonymous.call('balance_get', { owner: player.id })).owner, mine.owner);
  for (const [name, args, error] of [['site_energy', { site: 'phobos' }, 'bad_site'], ['site_energy', { site: 'jezero', after: 'soon' }, 'bad_input'],
    ['machine_energy', { id: 'nobody-here' }, 'not_found'], ['machine_energy', {}, 'bad_input'], ['site_balances', {}, 'bad_site'],
    ['balance_get', { owner: 'me' }, 'auth_required'], ['balance_get', { owner: founder }, 'no_account']]) {
    const refused = await anonymous.call(name, args);
    assert.ok(refused.isError, name);
    assert.deepEqual(data(refused), { error }, name + ' ' + JSON.stringify(args));
  }

  // A spent budget refuses them like any read: 429 with the wait over HTTP, a tool error over MCP.
  spent = true;
  const refused = await server.request('/api/sites/jezero/energy');
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get('retry-after'), '7');
  assert.deepEqual(await refused.json(), { error: 'read_budget' });
  assert.deepEqual(await server.json('/api/balances/' + player.id, {}, 429), { error: 'read_budget' });
  const tool = await signedIn.call('site_balances', { site: 'jezero' });
  assert.ok(tool.isError);
  assert.deepEqual(data(tool), { error: 'read_budget', retry_after_s: 7 });
  spent = false;

  // And they are counted a minute with the world's reads: 120 for an address.
  limitedTime = Math.floor(wallClock() / 60000) * 60000 + 1000;
  let answered = 0, last;
  for (; answered < 200; answered++) {
    last = await server.request('/api/sites/korolev/energy');
    if (last.status !== 200) break;
  }
  assert.ok(answered > 0 && answered <= 120, 'answered ' + answered);
  assert.equal(last.status, 429);
  assert.deepEqual(await last.json(), { error: 'rate_limit' });
});

test('ADF_WORLD=off: no economy routes and no economy tools', async (t) => {
  process.env.ADF_WORLD = 'off';
  t.after(() => { delete process.env.ADF_WORLD; });
  const server = await fixture(t, { elevationDir: '/nonexistent/grids' });
  const { token, player } = await server.signup('OFFECON');
  for (const route of ['/api/sites/jezero/energy', '/api/machines/some-thing/energy', '/api/machines/some-thing/recharges', '/api/sites/jezero/balances',
    '/api/sites/jezero/leaderboard', '/api/balances/me', '/api/balances/' + player.id, '/api/sites/jezero/ledger', '/api/sites/jezero/gifts']) {
    assert.deepEqual(await server.json(route, { token }, 404), { error: 'world_off' }, route);
  }
  assert.deepEqual(await server.json('/api/gifts/1/accept', { method: 'POST', token }, 404), { error: 'world_off' });
  const { names } = await mcp(t, server.url(), token);
  for (const name of [...TOOLS, ...WRITES]) assert.ok(!names.includes(name), name + ' is not offered');
  assert.ok(names.includes('design_list'));
});

test('open-mode HTTP and MCP share payments, gifts, public reads and refusal codes', async (t) => {
  legacyMarketRules(t);
  let h, market;
  h = await harness(t, { owed: (...args) => market?.bankFloor(...args) ?? 0,
    timers: { next: (skip) => market?.timers.next(skip) ?? null, fire: (...args) => market.timers.fire(...args) } });
  market = makeMarketRuntime(h.store.econ);
  market.attach(h.world);
  const app = express();
  let spent = false;
  // Only the explicit refusal below should spend the read budget in this fixture.
  const readBudget = {
    admit() {},
    spend() {},
    run(_req, fn) {
      if (spent) throw Object.assign(new ApiError(429, 'read_budget'), { retryAfter: 7 });
      return fn();
    },
  };
  let url;
  await mountApi(app, { root, store: h.store, stage: h.world, previews: {}, readBudget, publicUrl: () => url });
  app.use(sendError);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + server.address().port;
  const a = makeKey(), b = makeKey();
  const ada = h.store.createPlayer('Ada', a.keyHash), bo = h.store.createPlayer('Bo', b.keyHash);
  h.plot(ada, [0, 300]);
  h.plot(bo, [180, 300]);
  const bank = h.design('battery-bank.json');
  h.add(make('ada-bank', ada, bank, { kind: 'placement', battery_Wh: 9_000_000 / 3600 }));
  const anon = await mcp(t, url), adaTool = await mcp(t, url, a.token), boTool = await mcp(t, url, b.token);
  for (const name of [...TOOLS, ...WRITES]) assert.ok(anon.names.includes(name), name);
  for (const name of ['claim_register', 'claim_release']) assert.ok(!adaTool.names.includes(name), name);
  const request = async (route, status, options) => {
    const { token, method, body } = options ?? {};
    const response = await fetch(url + route, { method, headers: {
      ...(token && { Authorization: 'Bearer ' + token }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    }, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const post = (route, status, token, body) => request(route, status, { method: 'POST', token, body });
  const payment = { site: 'jezero', to: bo.id, J: 1_000_000 };
  assert.deepEqual(await post('/api/pay', 401, undefined, payment), { error: 'auth_required' });
  assert.deepEqual(data(await anon.call('pay', payment)), { error: 'auth_required' });
  const smallPay = data(await adaTool.call('pay', { ...payment, J: 1 }));
  assert.equal(smallPay.error, 'payment_too_small');
  assert.equal(smallPay.field, 'J');
  assert.deepEqual(smallPay.detail, { min_J: 1_000_000, got_J: 1 });
  const extraHttp = await post('/api/pay', 400, a.token, { ...payment, extra: true });
  assert.equal(extraHttp.error, 'bad_input');
  assert.equal(extraHttp.field, 'extra');
  // Over MCP the tool's own schema refuses the unknown argument, naming the ones it takes.
  const extraMcp = data(await adaTool.call('pay', { ...payment, extra: true }));
  assert.deepEqual([extraMcp.error, extraMcp.field], ['bad_input', 'extra']);
  const pay = await post('/api/pay', 200, a.token, payment);
  const payRow = { ...pay, from_name: 'Ada', to_name: 'Bo', ref_kind: null };
  assert.deepEqual(data(await anon.call('site_ledger', { site: 'jezero' })),
    await request('/api/sites/jezero/ledger', 200));
  assert.deepEqual((await request('/api/sites/jezero/ledger', 200)).entries, [payRow]);

  const offer = { thing: 'ada-bank', to: bo.id };
  const first = await post('/api/gifts', 201, a.token, offer);
  assert.deepEqual(data(await anon.call('site_gifts', { site: 'jezero' })),
    await request('/api/sites/jezero/gifts', 200));
  const wrongRecipient = data(await adaTool.call('gift_decline', { id: first.id }));
  assert.equal(wrongRecipient.error, 'not_recipient');
  assert.equal(wrongRecipient.field, 'id');
  assert.deepEqual(data(await boTool.call('gift_decline', { id: first.id })), { id: first.id, declined: true });
  const second = data(await adaTool.call('give', offer));
  assert.ok(second.id > first.id);
  assert.deepEqual(await post('/api/gifts/' + second.id + '/accept', 409, b.token), { error: 'insufficient_balance' });

  spent = true;
  assert.deepEqual(await request('/api/sites/jezero/gifts', 429), { error: 'read_budget' });
  const back = await boTool.call('pay', { site: 'jezero', to: ada.id, J: 1_000_000 });
  assert.ok(!back.isError, JSON.stringify(back));
  const accepted = await boTool.call('gift_accept', { id: second.id });
  assert.ok(!accepted.isError, JSON.stringify(accepted));
  spent = false;
  assert.equal(h.world.get('ada-bank').thing.owner.id, bo.id);
  assert.deepEqual((await request('/api/sites/jezero/gifts', 200)).gifts, []);
  const { entries } = await request('/api/sites/jezero/ledger', 200);
  assert.deepEqual(entries, [
    { ...data(accepted).entry, from_name: 'Ada', to_name: 'Bo', ref_kind: 'thing' },
    { ...data(back), from_name: 'Bo', to_name: 'Ada', ref_kind: null },
    payRow,
  ]);
  assert.deepEqual((await request('/api/sites/jezero/ledger?after=' + data(back).seq, 200)).entries, [payRow]);

  for (const name of ['market_list', 'market_post', 'market_take', 'market_close', 'socket_set']) assert.ok(anon.names.includes(name), name);
  const rover = h.design('starter-buggy.json');
  h.add(make('rover-sale', ada, rover, { pos: [30, 0] }));
  const offerData = { side: 'sell', thing: 'rover-sale', price_J: 2_000_000, expires: h.time + 30000 };
  assert.deepEqual(await post('/api/offers', 401, undefined, offerData), { error: 'auth_required' });
  const listed = await post('/api/offers', 201, a.token, offerData);
  assert.equal(listed.recommended_J, rover.stats.cost_J);
  assert.deepEqual([listed.last_trade_J, listed.median_trade_J_10_sols, listed.trades_10_sols], [null, null, 0]);
  assert.deepEqual(data(await anon.call('market_list', { site: 'jezero', book: 'offers' })),
    await request('/api/sites/jezero/offers', 200));
  assert.deepEqual(await post('/api/rentals/' + listed.id + '/take', 404, b.token, { sols: 1 }), { error: 'not_found' });
  spent = true;
  const trade = await boTool.call('market_take', { id: listed.id });
  assert.ok(!trade.isError, JSON.stringify(trade));
  spent = false;
  assert.deepEqual([data(trade).round_trip, data(trade).pair_trades_10_sols], [false, 1]);
  const tape = await request('/api/sites/jezero/trades', 200);
  assert.deepEqual(tape.trades, [{ ...data(trade), buyer_name: 'Bo', seller_name: 'Ada' }]);
  assert.deepEqual(data(await anon.call('market_list', { site: 'jezero', book: 'trades' })), tape);
  const rent = await post('/api/rentals', 201, b.token, { thing: 'rover-sale', price_J_per_sol: 100, max_sols: 2, deposit_J: 1 });
  const rented = await post('/api/rentals/' + rent.id + '/take', 200, a.token, { sols: 1 });
  assert.equal(rented.lessor_id, bo.id);
  assert.equal((await request('/api/sites/jezero/rentals', 200)).rentals[0].renter_id, ada.id);
  await post('/api/rentals/' + rent.id + '/return', 200, a.token);
  const loan = data(await boTool.call('market_post', { kind: 'loan', pledge: { thing: 'rover-sale' }, J: 500, repay_J: 501, due: h.time + 10000 }));
  const borrowed = await post('/api/loans/' + loan.id + '/take', 200, a.token);
  assert.equal(borrowed.lender_id, ada.id);
  assert.deepEqual([loan.last_trade_J, loan.median_trade_J_10_sols, loan.trades_10_sols], [2_000_000, 2_000_000, 1]);
  assert.ok(!(await boTool.call('market_close', { id: loan.id, action: 'repay' })).isError);
  await post('/api/sockets', 200, b.token, { bank: 'ada-bank', price: 700 });
  assert.equal((await request('/api/sites/jezero/sockets', 200)).sockets[0].price, 700);
  await post('/api/sockets/ada-bank/close', 200, b.token);
  assert.deepEqual((await request('/api/sites/jezero/sockets', 200)).sockets, []);

  const guide = (await boTool.call('guide', { topic: 'market' })).content[0].text.split('## Mars market')[1];
  const firstJoule = guide.split('Earn with a machine and no bank.')[1].split('Sell work, soil or power.')[0];
  assert.match(firstJoule, /kind:"charge".*drives there/);
  assert.doesNotMatch(firstJoule, /go_to/);
  assert.match(guide, /50 MJ from a bank at 900 mJ\/J earns 45 MJ of title/);
  assert.match(guide, /45 MJ of title at par into a bank puts 40\.5 MJ in the battery/);
  assert.match(guide, /land_get.*machines_list.*holdings.*balance_get.*available_J/s);
  assert.match(guide, /book:"offers".*side "sell".*market_take/s);
  assert.match(guide, /book:"rentals".*renter_id null.*market_take\(\{id, sols\}\)/s);
  assert.match(guide, /go_to to drive off the plot/);
  assert.match(guide, /energy already in it, which stays the lessor’s.*empty room/);
  assert.match(guide, /recommended_J measures make-energy.*median_trade_J_10_sols/);
  assert.match(guide, /socket_set\(\{bank, price\}\).*1000 means 1 J/s);
  const described = new Map(boTool.tools.map(({ name, description }) => [name, description]));
  assert.match(described.get('market_list'), /holdings.*machines and placements/);
  assert.match(described.get('market_take'), /a rental, sols;/);
  assert.match(described.get('socket_set'), /1000 is one joule/);
  assert.match(described.get('balance_get'), /owner is "me" or left out.*available_J/);

  const holds = await request('/api/sites/jezero/holdings', 200, { token: b.token });
  assert.deepEqual(holds.holdings.map(({ id, bank }) => [id, bank]), [['ada-bank', true], ['rover-sale', false]]);
  assert.deepEqual(holds.slots, { links: { used: 0, limit: 8 }, postings: { used: 0, limit: 16 } });
  assert.deepEqual(await request('/api/sites/jezero/holdings?owner=' + bo.id, 200), holds);
  assert.deepEqual(data(await anon.call('market_list', { site: 'jezero', book: 'holdings', owner: bo.id })), holds);
  assert.deepEqual(await request('/api/sites/jezero/holdings', 401), { error: 'auth_required' });
  assert.deepEqual(data(await boTool.call('market_list', { site: 'jezero', book: 'holdings' })), holds);
  const hopper = h.design('feed-bin.json');
  h.add(make('bo-hopper', bo, hopper, { kind: 'placement', pos: [180, 300] }));
  h.add(make('hauler', ada, rover, { pos: [0, 0] }));
  const order = await post('/api/orders', 201, b.token, {
    bin: 'bo-hopper', soil: 'any', m3: 0.5, price_J_per_m3: 100, expires: h.time + 30000,
  });
  assert.equal(order.held_J, 50);
  assert.deepEqual(data(await anon.call('market_list', { site: 'jezero', book: 'orders' })),
    await request('/api/sites/jezero/orders', 200));
  const haul = await adaTool.call('market_take', { id: order.id, thing: 'hauler' });
  assert.ok(!haul.isError, JSON.stringify(haul));
  assert.deepEqual(data(haul).program, [{ kind: 'transfer', to: 'bo-hopper', seconds: 30, order: order.id }]);
  assert.deepEqual((await request('/api/sites/jezero/deliveries', 200)).deliveries, []);
  assert.ok(!(await boTool.call('market_close', { id: order.id, action: 'cancel' })).isError);
  assert.deepEqual((await request('/api/sites/jezero/orders', 200)).orders, []);
  h.add(make('ada-buy-bank', ada, bank, { kind: 'placement', pos: [20, 300], battery_Wh: 0, time: h.time }));
  const sell = await post('/api/orders', 201, b.token, {
    source: 'ada-bank', J: 1000000, price_mJ_per_J: 1000, expires: h.time + 120000,
  });
  assert.equal(sell.kind, 'energy_sell');
  const link = await adaTool.call('market_take', { id: sell.id, into: 'ada-buy-bank' });
  assert.ok(!link.isError, JSON.stringify(link));
  assert.equal(data(link).link, undefined);
  assert.equal(data(link).taker_id, undefined);
  assert.equal(data(link).links.find(({ id }) => id === data(link).link_id).into, 'ada-buy-bank');
  assert.equal(data(link).links.find(({ id }) => id === data(link).link_id).source, 'ada-bank');
  assert.deepEqual((await request('/api/sites/jezero/orders', 200)).orders, []);
  const powerBook = await request('/api/sites/jezero/orders?commodity=power', 200);
  assert.equal(powerBook.orders[0].id, sell.id);
  assert.deepEqual(powerBook, data(await anon.call('market_list', { site: 'jezero', book: 'orders', commodity: 'power' })));
  const gridDue = h.store.econ.market.gridDue('jezero');
  const ledgerBefore = h.store.econ.ledgerHead('jezero');
  for (let i = 1; i <= 30; i++) {
    await h.at(h.time + 1000);
    const socket = await boTool.call('socket_set', { bank: 'ada-bank', price: 700 + i });
    assert.equal(data(socket).price, 700 + i);
    assert.equal(h.store.econ.market.gridDue('jezero'), gridDue);
  }
  assert.equal(h.store.econ.ledgerHead('jezero'), ledgerBefore);
  assert.deepEqual((await request('/api/sites/jezero/deliveries?commodity=power', 200)).deliveries, []);
  t.diagnostic('30 MCP socket reprices before the scheduled round, zero grid receipts');
  await post('/api/orders/' + sell.id + '/cancel', 200, a.token);
  const energy = await adaTool.call('market_post', {
    kind: 'energy', into: 'ada-buy-bank', J: 1000000, price_mJ_per_J: 1000, expires: h.time + 120000,
  });
  assert.ok(!energy.isError, JSON.stringify(energy));
  assert.equal(data(energy).held_mJ, 111111111);
  assert.ok(!Object.hasOwn(data(energy), 'price_basis'));
  assert.equal((await post('/api/orders/' + data(energy).id + '/take', 200, b.token, { source: 'ada-bank' })).links[0].source, 'ada-bank');

});
