import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import { mountApi, sendError } from '../api.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { GIFT_LIMIT, MIN_PAY_J } from '../econ/store.js';
import { makeEconWrites, recordId } from '../econ/writes.js';
import { makeKey } from '../auth.js';
import { root } from './fixture.js';
import { harness, make } from './world-fixture.js';

const site = 'jezero', MJ = MIN_PAY_J;

async function mcp(t, url, token) {
  const client = new Client({ name: 'econ-writes-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'),
    token && { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
  t.after(() => client.close());
  return { call: (name, args = {}) => client.callTool({ name, arguments: args }) };
}

async function setup(t) {
  let runtime;
  const h = await harness(t, {
    timers: {
      next: (skip) => runtime ? runtime.timers.next(skip) : null,
      fire: (...args) => runtime.timers.fire(...args),
    },
    owed: (...args) => runtime?.bankFloor(...args) ?? h.store.econ.owed(...args),
    socket: (...args) => runtime?.socket(...args) ?? null,
    lessor: (id) => runtime?.lessor(id) ?? null,
    delivery: (...args) => runtime?.delivery(...args) ?? null,
    energyDelivery: (...args) => runtime?.energyDelivery(...args) ?? null,
    ownerChanged: (...args) => runtime?.ownerChanged(...args),
    meter: (...args) => runtime ? runtime.meter(...args) : h.store.econ.meter(...args),
  });
  const a = h.player('Ada'), b = h.player('Bo'), c = h.player('Carmen'), landless = h.player('Dara');
  const plotA = h.plot(a, [0, 300]), plotB = h.plot(b, [200, 300]);
  h.world.land.grant(c, 'korolev', { pos: [0, 0], side_m: 120 });
  const bank = h.design('battery-bank.json');
  const rover = h.design('starter-buggy.json');
  h.add(make('bank-a', a, bank, { pos: [0, 300], kind: 'placement', battery_Wh: 10 * MJ / 3600 }));
  h.add(make('bank-b', b, bank, { pos: [200, 300], kind: 'placement', battery_Wh: 10 * MJ / 3600 }));
  h.add(make('rover-a', a, rover, { pos: [15, 300], battery_Wh: rover.stats.perf.battery_Wh / 2 }));
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const writes = makeEconWrites({ econ: h.store.econ, stage: h.world });
  const market = makeMarket({ econ: h.store.econ, stage: h.world });
  return { h, a, b, c, landless, plotA, plotB, bank, rover, writes, market };
}

function expectRefusal(fn, status, code, { field, reason } = {}) {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected ${code} (${status}), but call did not throw`);
  assert.equal(caught.status, status, `expected status ${status}, got ${caught.status} (${caught.message})`);
  assert.equal(caught.message, code, `expected code "${code}", got "${caught.message}"`);
  if (field !== undefined) {
    assert.equal(caught.field, field, `expected field "${field}", got "${caught.field}" (reason: ${caught.reason})`);
  }
  assert.equal(typeof caught.reason, 'string', `expected string reason for ${code}`);
  assert.ok(caught.reason.length > 0, `expected non-empty reason for ${code}`);
  if (reason) assert.match(caught.reason, reason);
  return caught;
}

test('C1: pay refusals name field, reason and payment minimum detail', async (t) => {
  const { h, a, b, c, landless, writes } = await setup(t);
  const founder = h.founder, commons = h.store.ensurePublic();

  // Non-object inputs and unknown arguments.
  expectRefusal(() => writes.pay(a, undefined), 400, 'bad_input', { field: 'input', reason: /missing.*to.*site.*J/i });
  expectRefusal(() => writes.pay(a, null), 400, 'bad_input', { field: 'input', reason: /object.*null/i });
  expectRefusal(() => writes.pay(a, []), 400, 'bad_input', { field: 'input', reason: /object.*array/i });
  expectRefusal(() => writes.pay(a, { to: b.id, site, J: MJ, bogus: 1 }), 400, 'bad_input', { field: 'bogus', reason: /allowed.*to.*site.*J/i });

  // J validation.
  expectRefusal(() => writes.pay(a, { to: b.id, site }), 400, 'bad_input', { field: 'J', reason: /missing/i });
  expectRefusal(() => writes.pay(a, { to: b.id, site, J: null }), 400, 'bad_input', { field: 'J', reason: /missing/i });
  expectRefusal(() => writes.pay(a, { to: b.id, site, J: '1000000' }), 400, 'bad_input', { field: 'J', reason: /whole.*string|string/i });
  expectRefusal(() => writes.pay(a, { to: b.id, site, J: 1.5 }), 400, 'bad_input', { field: 'J', reason: /whole/i });
  expectRefusal(() => writes.pay(a, { to: b.id, site, J: Number.NaN }), 400, 'bad_input', { field: 'J', reason: /finite/i });
  expectRefusal(() => writes.pay(a, { to: b.id, site, J: Number.MAX_SAFE_INTEGER }), 400, 'bad_input', { field: 'J', reason: /maximum/i });

  // site validation (preserves 404 bad_site).
  expectRefusal(() => writes.pay(a, { to: b.id, J: MJ }), 404, 'bad_site', { field: 'site', reason: /missing.*jezero.*korolev/i });
  expectRefusal(() => writes.pay(a, { to: b.id, site: 123, J: MJ }), 404, 'bad_site', { field: 'site', reason: /number/i });
  expectRefusal(() => writes.pay(a, { to: b.id, site: 'phobos', J: MJ }), 404, 'bad_site', { field: 'site', reason: /phobos.*jezero.*korolev/i });

  // Below 1 MJ minimum (preserves 400 payment_too_small and includes min_J in detail).
  const small = expectRefusal(() => writes.pay(a, { to: b.id, site, J: MJ - 1 }), 400, 'payment_too_small', { field: 'J', reason: /1 MJ|1000000/i });
  assert.equal(small.detail?.min_J, MJ);
  assert.equal(small.detail?.got_J, MJ - 1);
  const zero = expectRefusal(() => writes.pay(a, { to: b.id, site, J: 0 }), 400, 'payment_too_small', { field: 'J', reason: /1 MJ|1000000/i });
  assert.equal(zero.detail?.min_J, MJ);
  assert.equal(zero.detail?.got_J, 0);

  // to validation and eligibility refusals.
  expectRefusal(() => writes.pay(a, { site, J: MJ }), 400, 'bad_input', { field: 'to', reason: /missing/i });
  expectRefusal(() => writes.pay(a, { to: 42, site, J: MJ }), 400, 'bad_input', { field: 'to', reason: /number/i });
  expectRefusal(() => writes.pay(a, { to: 'bad id!', site, J: MJ }), 400, 'bad_input', { field: 'to', reason: /player id/i });
  expectRefusal(() => writes.pay(a, { to: 'no-such-player', site, J: MJ }), 404, 'not_found', { field: 'to', reason: /player/i });
  expectRefusal(() => writes.pay(a, { to: founder.id, site, J: MJ }), 403, 'reserved_owner', { field: 'to', reason: /reserved/i });
  expectRefusal(() => writes.pay(a, { to: commons.id, site, J: MJ }), 403, 'reserved_owner', { field: 'to', reason: /reserved/i });
  const callerReserved = expectRefusal(() => writes.pay(founder, { to: b.id, site, J: MJ }), 403, 'reserved_owner', { reason: /reserved/i });
  assert.equal(callerReserved.field, undefined);
  expectRefusal(() => writes.pay(a, { to: a.id, site, J: MJ }), 409, 'self_transfer', { field: 'to', reason: /yourself/i });
  expectRefusal(() => writes.pay(a, { to: landless.id, site, J: MJ }), 409, 'no_plot', { field: 'to', reason: /no plot/i });
  const wrongSite = expectRefusal(() => writes.pay(a, { to: c.id, site, J: MJ }), 409, 'wrong_site', { field: 'to', reason: /jezero/i });
  assert.equal(wrongSite.detail?.site, site);

  // Valid payment still succeeds.
  const entry = writes.pay(a, { to: b.id, site, J: MJ });
  assert.equal(entry.J, MJ);
});

test('C1: give refusals name field and reason for input and ownership errors', async (t) => {
  const { h, a, b, c, landless, plotA, plotB, bank, writes, market } = await setup(t);

  // Non-object inputs and unknown arguments.
  expectRefusal(() => writes.give(a, undefined), 400, 'bad_input', { field: 'input', reason: /missing.*to.*thing.*plot/i });
  expectRefusal(() => writes.give(a, null), 400, 'bad_input', { field: 'input', reason: /object.*null/i });
  expectRefusal(() => writes.give(a, []), 400, 'bad_input', { field: 'input', reason: /object.*array/i });
  expectRefusal(() => writes.give(a, { to: b.id, thing: 'bank-a', extra: 1 }), 400, 'bad_input', { field: 'extra', reason: /allowed.*to.*thing.*plot/i });

  // thing / plot combinations and formats.
  expectRefusal(() => writes.give(a, { to: b.id }), 400, 'bad_input', { field: 'thing', reason: /thing.*plot/i });
  expectRefusal(() => writes.give(a, { to: b.id, thing: 'bank-a', plot: plotA.id }), 400, 'bad_input', { field: 'plot', reason: /not both/i });
  expectRefusal(() => writes.give(a, { to: b.id, thing: null }), 400, 'bad_input', { field: 'thing', reason: /missing/i });
  expectRefusal(() => writes.give(a, { to: b.id, thing: 123 }), 400, 'bad_input', { field: 'thing', reason: /number/i });
  expectRefusal(() => writes.give(a, { to: b.id, thing: 'BAD ID' }), 400, 'bad_input', { field: 'thing', reason: /thing id/i });
  expectRefusal(() => writes.give(a, { to: b.id, plot: null }), 400, 'bad_input', { field: 'plot', reason: /missing/i });
  expectRefusal(() => writes.give(a, { to: b.id, plot: 123 }), 400, 'bad_input', { field: 'plot', reason: /number/i });
  expectRefusal(() => writes.give(a, { to: b.id, plot: 'BAD_PLOT' }), 400, 'bad_input', { field: 'plot', reason: /plot id/i });

  // Ownership and asset checks.
  expectRefusal(() => writes.give(a, { to: b.id, thing: 'no-such-thing' }), 404, 'not_found', { field: 'thing', reason: /thing/i });
  expectRefusal(() => writes.give(a, { to: b.id, plot: 'no-such-plot' }), 404, 'not_found', { field: 'plot', reason: /plot/i });
  expectRefusal(() => writes.give(a, { to: b.id, thing: 'bank-b' }), 403, 'not_owner', { field: 'thing', reason: /own.*thing/i });
  expectRefusal(() => writes.give(a, { to: b.id, plot: plotB.id }), 403, 'not_owner', { field: 'plot', reason: /own.*plot/i });

  // Reserved asset ownership.
  h.add(make('public-bank', h.store.ensurePublic(), bank, { pos: [50, 300], kind: 'placement' }));
  expectRefusal(() => writes.give(a, { to: b.id, thing: 'public-bank' }), 403, 'reserved_owner', { field: 'thing', reason: /reserved/i });

  // Recipient checks on give.
  expectRefusal(() => writes.give(a, { thing: 'bank-a' }), 400, 'bad_input', { field: 'to', reason: /missing/i });
  expectRefusal(() => writes.give(a, { to: 'missing', thing: 'bank-a' }), 404, 'not_found', { field: 'to', reason: /player/i });
  expectRefusal(() => writes.give(a, { to: a.id, thing: 'bank-a' }), 409, 'self_transfer', { field: 'to', reason: /yourself/i });
  expectRefusal(() => writes.give(a, { to: landless.id, thing: 'bank-a' }), 409, 'no_plot', { field: 'to', reason: /no plot/i });
  expectRefusal(() => writes.give(a, { to: c.id, thing: 'bank-a' }), 409, 'wrong_site', { field: 'to', reason: /jezero/i });

  // asset_promised and gift_exists.
  market.write.post(a, { kind: 'sell', thing: 'rover-a', price_J: 100, expires: h.time + 60_000 });
  expectRefusal(() => writes.give(a, { to: b.id, thing: 'rover-a' }), 409, 'asset_promised', { field: 'thing', reason: /promised/i });

  const offer = writes.give(a, { to: b.id, thing: 'bank-a' });
  assert.equal(offer.asset_id, 'bank-a');
  expectRefusal(() => writes.give(a, { to: b.id, thing: 'bank-a' }), 409, 'gift_exists', { field: 'thing', reason: /already exists/i });

  // gift_limit includes detail.
  for (let i = 1; i <= GIFT_LIMIT; i++) {
    h.add(make(`extra-bank-${i}`, a, bank, { pos: [i * 25, 0], kind: 'placement' }));
    if (i < GIFT_LIMIT) writes.give(a, { to: b.id, thing: `extra-bank-${i}` });
  }
  const over = expectRefusal(() => writes.give(a, { to: b.id, thing: `extra-bank-${GIFT_LIMIT}` }), 409, 'gift_limit', { reason: new RegExp(String(GIFT_LIMIT)) });
  assert.equal(over.detail?.limit, GIFT_LIMIT);
  assert.equal(over.detail?.open, GIFT_LIMIT);
});

test('C1: gift_accept, gift_decline and recordId refusals name field and reason', async (t) => {
  const { h, a, b, writes } = await setup(t);
  const offer = writes.give(a, { to: b.id, thing: 'bank-a' });

  for (const action of ['accept', 'decline']) {
    expectRefusal(() => writes[action](b, undefined), 400, 'bad_input', { field: 'input', reason: /missing.*id/i });
    expectRefusal(() => writes[action](b, null), 400, 'bad_input', { field: 'input', reason: /object.*null/i });
    expectRefusal(() => writes[action](b, []), 400, 'bad_input', { field: 'input', reason: /object.*array/i });
    expectRefusal(() => writes[action](b, { id: offer.id, extra: true }), 400, 'bad_input', { field: 'extra', reason: /allowed.*id/i });
    expectRefusal(() => writes[action](b, {}), 400, 'bad_input', { field: 'id', reason: /missing/i });
    expectRefusal(() => writes[action](b, { id: null }), 400, 'bad_input', { field: 'id', reason: /missing/i });
    expectRefusal(() => writes[action](b, { id: 'abc' }), 400, 'bad_input', { field: 'id', reason: /string/i });
    expectRefusal(() => writes[action](b, { id: 0 }), 400, 'bad_input', { field: 'id', reason: /positive|>= 1/i });
    expectRefusal(() => writes[action](b, { id: -2 }), 400, 'bad_input', { field: 'id', reason: /positive|>= 1/i });
    expectRefusal(() => writes[action](b, { id: 1.5 }), 400, 'bad_input', { field: 'id', reason: /positive|>= 1/i });
    expectRefusal(() => writes[action](b, { id: '0' }), 400, 'bad_input', { field: 'id', reason: /positive|>= 1/i });
    expectRefusal(() => writes[action](b, { id: 999999 }), 404, 'not_found', { field: 'id', reason: /gift/i });
    expectRefusal(() => writes[action](a, { id: offer.id }), 403, 'not_recipient', { field: 'id', reason: /not offered to you/i });
  }

  // Numeric string id is still accepted.
  assert.deepEqual(writes.decline(b, { id: String(offer.id) }), { id: offer.id, declined: true });

  // Direct recordId helper preserves behavior with field/reason.
  assert.equal(recordId(5), 5);
  assert.equal(recordId('42'), 42);
  expectRefusal(() => recordId(undefined), 400, 'bad_input', { field: 'id', reason: /missing/i });
  expectRefusal(() => recordId('xyz'), 400, 'bad_input', { field: 'id', reason: /string/i });
  expectRefusal(() => recordId(0), 400, 'bad_input', { field: 'id', reason: /positive|>= 1/i });

  // Giver no longer owns the offered thing at accept time.
  const roverGift = writes.give(a, { to: b.id, thing: 'rover-a' });
  const c2 = h.player('Cora');
  h.plot(c2, [400, 300]);
  h.world.setOwner('rover-a', c2, h.time);
  expectRefusal(() => writes.accept(b, { id: roverGift.id }), 403, 'not_owner', { field: 'id', reason: /giver no longer owns/i });

  // Recipient without a plot at accept time (e.g. transferred their plot away).
  const third = writes.give(a, { to: b.id, thing: 'bank-a' });
  const plotGift = writes.give(b, { to: a.id, plot: h.world.land.mine(b).parcels[0].id });
  writes.accept(a, { id: plotGift.id });
  expectRefusal(() => writes.accept(b, { id: third.id }), 409, 'no_plot', { reason: /no plot/i });

  // Expired gift reports field, reason and detail.
  h.time = third.expires_at;
  const expired = expectRefusal(() => writes.accept(b, { id: third.id }), 409, 'gift_expired', { field: 'id', reason: /expired/i });
  assert.equal(expired.detail?.expires_at_ms, third.expires_at);
  assert.equal(expired.detail?.now_ms, h.time);
});

test('C1: HTTP and MCP carry field, reason and detail for pay, give and gift tools', async (t) => {
  let h, market;
  h = await harness(t, {
    owed: (...args) => market?.bankFloor(...args) ?? 0,
    timers: { next: (skip) => market?.timers.next(skip) ?? null, fire: (...args) => market.timers.fire(...args) },
  });
  market = makeMarketRuntime(h.store.econ);
  market.attach(h.world);
  const app = express();
  let url;
  await mountApi(app, { root, store: h.store, stage: h.world, previews: {}, publicUrl: () => url });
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
  h.add(make('ada-bank', ada, bank, { kind: 'placement', battery_Wh: 9 * MJ / 3600 }));

  const adaTool = await mcp(t, url, a.token);

  // MCP pay below minimum includes field, reason, detail.
  const smallMcp = await adaTool.call('pay', { site, to: bo.id, J: 500 });
  assert.equal(smallMcp.isError, true);
  assert.equal(smallMcp.structuredContent.error, 'payment_too_small');
  assert.equal(smallMcp.structuredContent.field, 'J');
  assert.match(smallMcp.structuredContent.reason, /1 MJ|1000000/i);
  assert.deepEqual(smallMcp.structuredContent.detail, { min_J: MJ, got_J: 500 });

  // HTTP /api/pay unknown argument includes field and reason.
  const httpRes = await fetch(url + '/api/pay', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + a.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ site, to: bo.id, J: MJ, bogus: 1 }),
  });
  assert.equal(httpRes.status, 400);
  const httpBody = await httpRes.json();
  assert.equal(httpBody.error, 'bad_input');
  assert.equal(httpBody.field, 'bogus');
  assert.match(httpBody.reason, /allowed.*to.*site.*J/i);

  // MCP give with both thing and plot.
  const bothMcp = await adaTool.call('give', { to: bo.id, thing: 'ada-bank', plot: 'p-1' });
  assert.equal(bothMcp.isError, true);
  assert.equal(bothMcp.structuredContent.error, 'bad_input');
  assert.equal(bothMcp.structuredContent.field, 'plot');
  assert.match(bothMcp.structuredContent.reason, /not both/i);

  // MCP gift_accept missing id.
  const acceptMcp = await adaTool.call('gift_accept', {});
  assert.equal(acceptMcp.isError, true);
  assert.equal(acceptMcp.structuredContent.error, 'bad_input');
  assert.equal(acceptMcp.structuredContent.field, 'id');
  assert.match(acceptMcp.structuredContent.reason, /missing/i);
});
