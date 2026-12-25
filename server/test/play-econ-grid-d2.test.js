import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import test from 'node:test';
import { mountApi, sendError } from '../api.js';
import { makeKey } from '../auth.js';
import { makeMarketRuntime } from '../econ/market.js';
import { root } from './fixture.js';
import { harness, make } from './world-fixture.js';

const site = 'jezero', MJ = 1e6;

async function mcp(t, url, token) {
  const client = new Client({ name: 'd2-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'),
    { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
  t.after(() => client.close());
  return { call: (name, args = {}) => client.callTool({ name, arguments: args }) };
}

test('D2: redeem nothing_owed explains site-wide netting, owed_J and requested_J over HTTP and MCP', async (t) => {
  let market;
  const h = await harness(t, {
    owed: (...args) => market?.bankFloor(...args) ?? 0,
    timers: {
      checkpoint: () => market?.timers.checkpoint() ?? 0,
      afterGrid: (...args) => market.timers.afterGrid(...args),
      next: (skip) => market?.timers.next(skip) ?? null,
      fire: (...args) => market.timers.fire(...args),
    },
    meter: (...args) => market?.meter(...args),
  });
  market = makeMarketRuntime(h.store.econ);
  market.attach(h.world);

  const app = express();
  const readBudget = { admit() {}, spend() {}, run(_req, fn) { return fn(); } };
  let url;
  await mountApi(app, { root, store: h.store, stage: h.world, previews: {}, readBudget, publicUrl: () => url });
  app.use(sendError);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + server.address().port;

  const kAlder = makeKey(), kBirch = makeKey(), kAspen = makeKey();
  const alder = h.store.createPlayer('Alder', kAlder.keyHash);
  const birch = h.store.createPlayer('Birch', kBirch.keyHash);
  const aspen = h.store.createPlayer('Aspen', kAspen.keyHash);
  h.plot(alder, [0, 0]);
  h.plot(birch, [200, 0]);
  h.plot(aspen, [400, 0]);
  const bank = h.design('battery-bank.json');
  h.add(make('alder-bank', alder, bank, { kind: 'placement', pos: [0, 0], battery_Wh: 100 * MJ / 3600 }));
  h.add(make('birch-bank', birch, bank, { kind: 'placement', pos: [200, 0], battery_Wh: 100 * MJ / 3600 }));
  h.add(make('aspen-bank', aspen, bank, { kind: 'placement', pos: [400, 0], battery_Wh: 100 * MJ / 3600 }));

  const birchMcp = await mcp(t, url, kBirch.token);
  const aspenMcp = await mcp(t, url, kAspen.token);

  const post = async (route, token, body, expectedStatus) => {
    const res = await fetch(url + route, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    assert.equal(res.status, expectedStatus, JSON.stringify(json));
    return json;
  };

  await t.test('pay, give and gift_accept carry field, reason and detail over HTTP and MCP', async () => {
    const refused = async (name, args) => { const reply = await birchMcp.call(name, args); assert.equal(reply.isError, true, name); return reply.structuredContent; };
    const small = await refused('pay', { site, to: alder.id, J: 500 });
    assert.deepEqual([small.error, small.field, small.detail], ['payment_too_small', 'J', { min_J: MJ, got_J: 500 }]);
    assert.match(small.reason, /1 MJ|1000000/i);
    const unknown = await post('/api/pay', kBirch.token, { site, to: alder.id, J: MJ, bogus: 1 }, 400);
    assert.deepEqual([unknown.error, unknown.field], ['bad_input', 'bogus']);
    assert.match(unknown.reason, /allowed.*to.*site.*J/i);
    const both = await refused('give', { to: alder.id, thing: 'birch-bank', plot: 'p-1' });
    assert.deepEqual([both.error, both.field], ['bad_input', 'plot']);
    assert.match(both.reason, /not both/i);
    const missing = await refused('gift_accept', {});
    assert.deepEqual([missing.error, missing.field], ['bad_input', 'id']);
    assert.match(missing.reason, /missing/i);
  });

  // Case 1: Neither player has net title (both 0).
  const zeroHttp = await post('/api/redeem', kBirch.token, {
    site, source: 'alder-bank', into: 'birch-bank', J: 5 * MJ,
  }, 409);
  assert.equal(zeroHttp.error, 'nothing_owed');
  assert.match(zeroHttp.reason, /netted across the whole site/i);
  assert.deepEqual(zeroHttp.detail, {
    site, source: 'alder-bank', debtor_id: alder.id, debtor_name: 'Alder',
    caller_title_J: 0, debtor_title_J: 0, owed_J: 0, requested_J: 5 * MJ,
  });

  // Case 2: Alder owes Birch 20 MJ, then Birch pays Aspen 50 MJ -> Birch's net site title flips to -30 MJ.
  // Birch tries to redeem from Alder (who still has -20 MJ net site title).
  await post('/api/pay', kAlder.token, { site, to: birch.id, J: 20 * MJ }, 200);
  await post('/api/pay', kBirch.token, { site, to: aspen.id, J: 50 * MJ }, 200);

  const nettedArgs = { site, source: 'alder-bank', into: 'birch-bank', J: 10 * MJ };
  const nettedHttp = await post('/api/redeem', kBirch.token, nettedArgs, 409);
  assert.equal(nettedHttp.error, 'nothing_owed');
  assert.match(nettedHttp.reason, /netted across the whole site/i);
  assert.match(nettedHttp.reason, /net site title is not positive/i);
  assert.deepEqual(nettedHttp.detail, {
    site, source: 'alder-bank', debtor_id: alder.id, debtor_name: 'Alder',
    caller_title_J: -30 * MJ, debtor_title_J: -20 * MJ, owed_J: 0, requested_J: 10 * MJ,
  });

  const nettedMcp = await birchMcp.call('redeem', nettedArgs);
  assert.equal(nettedMcp.isError, true);
  assert.equal(nettedMcp.structuredContent.error, 'nothing_owed');
  assert.equal(nettedMcp.structuredContent.reason, nettedHttp.reason);
  assert.deepEqual(nettedMcp.structuredContent.detail, nettedHttp.detail);
  assert.match(nettedMcp.content[0].text, /^nothing_owed: .*netted across the whole site/i);

  // Case 3: Aspen has +50 MJ net site title, but tries to redeem from a non-debtor bank.
  // First make Alder owe 0 by having Aspen pay Alder 20 MJ (Aspen +30 MJ, Alder 0, Birch -30 MJ).
  await post('/api/pay', kAspen.token, { site, to: alder.id, J: 20 * MJ }, 200);
  const nonDebtorArgs = { site, source: 'alder-bank', into: 'aspen-bank', J: 15 * MJ };
  const nonDebtorMcp = await aspenMcp.call('redeem', nonDebtorArgs);
  assert.equal(nonDebtorMcp.isError, true);
  assert.equal(nonDebtorMcp.structuredContent.error, 'nothing_owed');
  assert.match(nonDebtorMcp.structuredContent.reason, /netted across the whole site/i);
  assert.match(nonDebtorMcp.structuredContent.reason, /no net site debt/i);
  assert.deepEqual(nonDebtorMcp.structuredContent.detail, {
    site, source: 'alder-bank', debtor_id: alder.id, debtor_name: 'Alder',
    caller_title_J: 30 * MJ, debtor_title_J: 0, owed_J: 0, requested_J: 15 * MJ,
  });
});
