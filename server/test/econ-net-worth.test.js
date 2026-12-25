import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import test from 'node:test';
import { marsTime } from '../../shared/marstime.js';
import { millijoules } from '../../shared/sim/state.js';
import { mountApi, sendError } from '../api.js';
import { makeKey } from '../auth.js';
import { makeMarket, makeMarketRuntime } from '../econ/market.js';
import { joules, millis } from '../econ/money.js';
import { ECON_PAGE, makeEconReads } from '../econ/reads.js';
import { makeEconWrites } from '../econ/writes.js';
import { makeDesign } from '../input.js';
import { root } from './fixture.js';
import { EPOCH, harness, make, stockThing } from './world-fixture.js';

const data = (reply) => reply.structuredContent ?? JSON.parse(reply.content[0].text);

function assertNetWorthIdentity(row, label = '') {
  const b = row.assets_breakdown;
  assert.ok(b && typeof b === 'object', `${label}: missing assets_breakdown`);
  const breakdownSum =
    b.machines_embodied_J +
    b.structures_embodied_J +
    b.machine_batteries_J +
    b.cargo_inventory_J +
    b.active_builds_J +
    b.groundwork_J;
  assert.equal(row.assets_embodied_J, breakdownSum, `${label}: assets_embodied_J === sum(assets_breakdown)`);
  if (row.bank_J !== undefined) {
    assert.equal(row.liquid_bank_J + row.escrow_J, row.bank_J, `${label}: liquid_bank_J + escrow_J === bank_J`);
  }
  if (row.held_J !== undefined) {
    assert.equal(row.escrow_J, row.held_J, `${label}: escrow_J === held_J`);
  }
  assert.equal(
    row.net_worth_J,
    row.liquid_bank_J + row.escrow_J + row.title_J + row.assets_embodied_J,
    `${label}: net_worth_J === liquid_bank_J + escrow_J + title_J + assets_embodied_J`,
  );
  if (row.bank_J !== undefined) {
    assert.equal(
      row.net_worth_J,
      row.bank_J + row.title_J + row.assets_embodied_J,
      `${label}: net_worth_J === bank_J + title_J + assets_embodied_J`,
    );
  }
  if (row.net_worth_mJ !== undefined && row.liquid_bank_mJ !== undefined && row.escrow_mJ !== undefined &&
      row.title_mJ !== undefined && row.assets_embodied_mJ !== undefined) {
    assert.equal(
      row.net_worth_mJ,
      row.liquid_bank_mJ + row.escrow_mJ + row.title_mJ + row.assets_embodied_mJ,
      `${label}: exact mJ identity`,
    );
  }
}

async function openHarness(t, opts = {}) {
  let h, runtime;
  h = await harness(t, {
    ...opts,
    meter: (rows, charges) => h.store.econ.meter(rows, charges),
    lessor: (id) => runtime?.lessor(id),
    owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    timers: {
      next: (skip) => runtime?.timers.next(skip) ?? null,
      fire: (...args) => runtime.timers.fire(...args),
    },
  });
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const market = makeMarket({ econ: h.store.econ, stage: h.world });
  const writes = makeEconWrites({ econ: h.store.econ, stage: h.world });
  const reads = makeEconReads({ econ: h.store.econ, stage: h.world, market });
  return { h, runtime, market, writes, reads };
}

function smallProduct(h, owner, { kind = 'structure', size = 0.1 } = {}) {
  const part = { type: 'box', material: 'concrete', size: [size, size, size] };
  const design = makeDesign({ name: 'NetWorth Product', kind, parts: [part] });
  h.store.transaction(() => h.store.putDesign(owner.id, design, true));
  return design;
}

function recordGroundwork(econ, { site = 'jezero', plot, owner, mJ, time = EPOCH }) {
  econ.meter([{
    site,
    sol: marsTime(time).sol,
    thing_id: plot,
    owner_id: owner,
    kind: 'groundwork',
    mJ,
    ms: 1000,
  }]);
}

async function startOpenServer(t, h) {
  const app = express();
  const readBudget = { admit() {}, spend() {}, run(_req, fn) { return fn(); } };
  let url;
  await mountApi(app, { root, store: h.store, stage: h.world, previews: {}, readBudget, publicUrl: () => url });
  app.use(sendError);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  url = `http://127.0.0.1:${server.address().port}`;
  const json = async (path, { method = 'GET', token, body } = {}, status = 200) => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(url + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const parsed = await res.json();
    assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(parsed)}`);
    return parsed;
  };
  const mcp = async (token) => {
    const client = new Client({ name: 'net-worth-test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(
      new URL(url + '/mcp'),
      token && { requestInit: { headers: { Authorization: 'Bearer ' + token } } },
    ));
    t.after(() => client.close());
    return { call: (name, args = {}) => client.callTool({ name, arguments: args }) };
  };
  return { url, json, mcp };
}

test('exact net_worth_J identity and zero double-counting across bank, escrow, titles, hardware, batteries, cargo, groundwork, and rentals', async (t) => {
  const { h, market, writes, reads } = await openHarness(t);
  const ada = h.player('Ada');
  const bo = h.player('Bo');
  const plotAda = h.plot(ada, [0, 0]);
  const plotBo = h.plot(bo, [150, 0]);

  const bankDesign = h.design('battery-bank.json');
  const solarDesign = h.design('solar-array.json');
  const buggyDesign = h.shipped('starter-buggy.json');

  const bankWh = 5000;
  const buggyWh = 200;
  const solarCargo_mJ = 420_000; // 420 J of stockpiled cargo/soil on a structure
  const buggyCargo_mJ = 180_500; // 180.5 J of stockpiled soil in buggy hopper

  const adaBank = make('ada-bank', ada, bankDesign, { kind: 'placement', pos: [0, 0], battery_Wh: bankWh });
  const adaSolar = make('ada-solar', ada, solarDesign, { kind: 'placement', pos: [20, 0] });
  adaSolar.soil_mJ = solarCargo_mJ;
  const adaBuggy = make('ada-buggy', ada, buggyDesign, { pos: [10, 10], battery_Wh: buggyWh });
  adaBuggy.soil_mJ = buggyCargo_mJ;

  const boBank = make('bo-bank', bo, bankDesign, { kind: 'placement', pos: [150, 0], battery_Wh: 2000 });
  const boBuggy = make('bo-buggy', bo, buggyDesign, { pos: [160, 10], battery_Wh: 100 });
  h.add(adaBank, adaSolar, adaBuggy, boBank, boBuggy);

  // Record groundwork on Ada's plot (50_000_000 mJ = 50_000 J).
  const groundwork_mJ = 50_000_000;
  recordGroundwork(h.store.econ, { plot: plotAda.id, owner: ada.id, mJ: groundwork_mJ });

  // Snapshot Ada before placing an escrow hold or taking a title.
  const beforeEscrow = reads.balance(ada.id, ada).balances.find((b) => b.site === 'jezero');
  assertNetWorthIdentity(beforeEscrow, 'ada-before-escrow');

  // Verify bank battery is NOT counted in machine_batteries_J (only the non-bank buggy's 200 Wh = 720,000 J is).
  assert.equal(beforeEscrow.bank_J, Math.floor(bankWh * 3600));
  assert.equal(beforeEscrow.assets_breakdown.machine_batteries_J, Math.floor(joules(millijoules(buggyWh))));
  assert.equal(beforeEscrow.assets_breakdown.machines_embodied_J, Math.floor(joules(millis(buggyDesign.stats.cost_J))));
  assert.equal(
    beforeEscrow.assets_breakdown.structures_embodied_J,
    Math.floor(joules(millis(bankDesign.stats.cost_J) + millis(solarDesign.stats.cost_J))),
  );
  assert.equal(beforeEscrow.assets_breakdown.cargo_inventory_J, Math.floor(joules(solarCargo_mJ + buggyCargo_mJ)));
  assert.equal(beforeEscrow.assets_breakdown.active_builds_J, 0);
  assert.equal(beforeEscrow.assets_breakdown.groundwork_J, 50_000);
  assert.equal(beforeEscrow.escrow_J, 0);
  assert.equal(beforeEscrow.liquid_bank_J, beforeEscrow.bank_J);

  // Move funds into escrow by placing an active buy offer on the market.
  const escrowDeposit_J = 1_000_000;
  market.write.post(ada, {
    kind: 'buy',
    site: 'jezero',
    design_id: buggyDesign.id,
    price_J: escrowDeposit_J,
    expires: h.time + 3_600_000,
  });

  const withEscrow = reads.balance(ada.id, ada).balances.find((b) => b.site === 'jezero');
  assertNetWorthIdentity(withEscrow, 'ada-with-escrow');
  assert.equal(withEscrow.escrow_J, escrowDeposit_J, 'escrow_J reflects active order hold');
  assert.equal(withEscrow.held_J, escrowDeposit_J);
  assert.equal(withEscrow.liquid_bank_J, beforeEscrow.bank_J - escrowDeposit_J);
  assert.equal(withEscrow.net_worth_J, beforeEscrow.net_worth_J, 'escrow must NEVER double-count on top of bank_J');
  assert.equal(withEscrow.net_worth_mJ, beforeEscrow.net_worth_mJ, 'exact mJ net worth unchanged by escrow hold');

  // Create a direct title transfer (Ada pays Bo 1,000,000 J -> Ada gets -1,000,000 J title debt, Bo gets +1,000,000 J positive title).
  const transfer_J = 1_000_000;
  const boBeforePay = reads.balance(bo.id, bo).balances.find((b) => b.site === 'jezero');
  writes.pay(ada, { site: 'jezero', to: bo.id, J: transfer_J });

  const adaAfterPay = reads.balance(ada.id, ada).balances.find((b) => b.site === 'jezero');
  const boAfterPay = reads.balance(bo.id, bo).balances.find((b) => b.site === 'jezero');
  assertNetWorthIdentity(adaAfterPay, 'ada-after-negative-title');
  assertNetWorthIdentity(boAfterPay, 'bo-after-positive-title');
  assert.equal(adaAfterPay.title_J, -transfer_J);
  assert.equal(boAfterPay.title_J, transfer_J);
  assert.equal(adaAfterPay.net_worth_J, withEscrow.net_worth_J - transfer_J);
  assert.equal(boAfterPay.net_worth_J, boBeforePay.net_worth_J + transfer_J);
  assert.equal(
    adaAfterPay.net_worth_J + boAfterPay.net_worth_J,
    withEscrow.net_worth_J + boBeforePay.net_worth_J,
    'title transfer conserves combined net worth',
  );

  // Rent bo-buggy to Ada: hardware must stay on Bo (lessor), never double-counted on Ada!
  const adaBeforeRent = reads.balance(ada.id, ada).balances.find((b) => b.site === 'jezero');
  const boBeforeRent = reads.balance(bo.id, bo).balances.find((b) => b.site === 'jezero');
  const { id: rentalId } = market.write.post(bo, {
    kind: 'rent',
    site: 'jezero',
    thing: 'bo-buggy',
    price_J_per_sol: 200_000,
    max_sols: 2,
    deposit_J: 50_000,
  });
  market.write.take(ada, { id: rentalId, sols: 1 });

  const adaAfterRent = reads.balance(ada.id, ada).balances.find((b) => b.site === 'jezero');
  const boAfterRent = reads.balance(bo.id, bo).balances.find((b) => b.site === 'jezero');
  assertNetWorthIdentity(adaAfterRent, 'ada-after-renting-bo-buggy');
  assertNetWorthIdentity(boAfterRent, 'bo-after-leasing-bo-buggy');
  // Lessor Bo still owns bo-buggy's hardware; renter Ada does NOT gain bo-buggy's machines_embodied_J.
  assert.equal(boAfterRent.assets_breakdown.machines_embodied_J, boBeforeRent.assets_breakdown.machines_embodied_J);
  assert.equal(adaAfterRent.assets_breakdown.machines_embodied_J, adaBeforeRent.assets_breakdown.machines_embodied_J);
  // Combined embodied hardware across Ada + Bo is conserved (zero double-counting).
  assert.equal(
    adaAfterRent.assets_breakdown.machines_embodied_J + boAfterRent.assets_breakdown.machines_embodied_J,
    adaBeforeRent.assets_breakdown.machines_embodied_J + boBeforeRent.assets_breakdown.machines_embodied_J,
  );
  // Sanity: plotBo exists and has no groundwork.
  assert.ok(plotBo.id);
});

test('active_builds_J tracks real in-progress fabrication and conserves embodied energy through completion', async (t) => {
  const { h, reads } = await openHarness(t);
  const ann = h.player('Ann');
  h.plot(ann, [0, 0]);
  const fabDesign = h.design('fabricator.json');
  const bankDesign = h.design('battery-bank.json');
  const blueprint = smallProduct(h, ann, { kind: 'structure', size: 0.1 });

  const initialCargo_mJ = 600_000;
  const fab = make('ann-fab', ann, fabDesign, { kind: 'placement', pos: [0, 0], time: h.time, battery_Wh: 0 });
  stockThing(fab, blueprint, { multiplier: 2, mJ: initialCargo_mJ });
  const bank = make('ann-bank', ann, bankDesign, { kind: 'placement', pos: [30, 0], time: h.time, battery_Wh: 2000 });
  h.add(fab, bank);

  const before = reads.balance(ann.id, ann).balances.find((b) => b.site === 'jezero');
  assertNetWorthIdentity(before, 'ann-before-build');
  assert.equal(before.assets_breakdown.active_builds_J, 0);
  assert.equal(before.assets_breakdown.cargo_inventory_J, Math.floor(joules(initialCargo_mJ)));

  // Start fabrication of the structure.
  h.world.command(ann, 'ann-fab', { kind: 'build', design_id: blueprint.id });
  const buildTotal_mJ = Math.round(blueprint.stats.cost_J * 1000);
  // Fabricator runs at 150,000 W -> compute half-way time.
  const halfMs = Math.max(1000, Math.floor((buildTotal_mJ / 1000) / 150_000 * 500));
  await h.at(h.time + halfMs);

  const mid = reads.balance(ann.id, ann).balances.find((b) => b.site === 'jezero');
  assertNetWorthIdentity(mid, 'ann-mid-build');
  assert.ok(mid.assets_breakdown.active_builds_J > 0, `expected active_builds_J > 0 mid-build, got ${mid.assets_breakdown.active_builds_J}`);
  assert.ok(mid.bank_mJ < before.bank_mJ, 'bank energy drawn during build');
  assert.ok(mid.assets_breakdown.cargo_inventory_J < before.assets_breakdown.cargo_inventory_J, 'cargo soil drawn into active build');

  // Exact conservation check mid-build:
  // bank_mJ + cargo_inventory_mJ + active_builds_mJ + charge/grid losses === before.(bank_mJ + cargo_inventory_mJ)
  const midSite = reads.siteEnergy('jezero');
  const midLosses_mJ = Math.round(midSite.sols.reduce((s, d) => s + d.lost_J, 0) * 1000);
  assert.ok(
    Math.abs((before.net_worth_mJ - mid.net_worth_mJ) - midLosses_mJ) <= 10,
    `mid-build net_worth_mJ delta (${before.net_worth_mJ - mid.net_worth_mJ}) should match metered losses (${midLosses_mJ})`,
  );

  // Advance until fabrication finishes.
  await h.at(h.time + halfMs * 6 + 60_000);
  const after = reads.balance(ann.id, ann).balances.find((b) => b.site === 'jezero');
  assertNetWorthIdentity(after, 'ann-after-build');
  assert.equal(after.assets_breakdown.active_builds_J, 0, 'active_builds_J returns to 0 after completion');
  assert.ok(
    after.assets_breakdown.structures_embodied_J > before.assets_breakdown.structures_embodied_J,
    'completed structure embodied energy is added to structures_embodied_J',
  );

  const afterSite = reads.siteEnergy('jezero');
  const afterLosses_mJ = Math.round(afterSite.sols.reduce((s, d) => s + d.lost_J, 0) * 1000);
  assert.ok(
    Math.abs((before.net_worth_mJ - after.net_worth_mJ) - afterLosses_mJ) <= 10,
    `post-build net_worth_mJ delta (${before.net_worth_mJ - after.net_worth_mJ}) should match metered losses (${afterLosses_mJ})`,
  );
});

test('site_leaderboard ranks infrastructure-heavy players above liquid hoarders, excludes FOUNDER/PUBLIC, tie-breaks deterministically, and paginates', async (t) => {
  const { h, reads } = await openHarness(t);
  const founder = h.founder;
  const commonsId = h.store.econ.publicOwner();
  const commons = commonsId ? h.store.econ.player(commonsId) : h.player('PUBLIC');
  const builder = h.player('Builder');   // No bank, lots of physical assets -> must rank #1!
  const hoarder = h.player('Hoarder');   // Small liquid bank only -> must rank #2!
  const tieA = h.player('TieA');         // Equal net worth -> deterministic tie-break by player ID
  const tieB = h.player('TieB');         // Equal net worth -> deterministic tie-break by player ID
  const squatter = h.player('Squatter'); // Plot only, 0 J -> still included on leaderboard at bottom

  const plotBuilder = h.plot(builder, [0, 0]);
  h.plot(hoarder, [150, 0]);
  h.plot(tieA, [300, 0]);
  h.plot(tieB, [450, 0]);
  h.plot(squatter, [600, 0]);

  const bankDesign = h.design('battery-bank.json');
  const solarDesign = h.design('solar-array.json');
  const buggyDesign = h.shipped('starter-buggy.json');

  // FOUNDER and PUBLIC have huge banks & structures — must NEVER appear on leaderboard.
  h.add(
    make('founder-bank', founder, bankDesign, { kind: 'placement', pos: [0, 300], battery_Wh: 20_000 }),
    make('public-solar', commons, solarDesign, { kind: 'placement', pos: [50, 300] }),
    // Builder: NO bank at all, but owns 2 solar arrays + 2 buggies + groundwork.
    make('b-solar-1', builder, solarDesign, { kind: 'placement', pos: [0, 0] }),
    make('b-solar-2', builder, solarDesign, { kind: 'placement', pos: [20, 0] }),
    make('b-buggy-1', builder, buggyDesign, { pos: [10, 10], battery_Wh: 300 }),
    make('b-buggy-2', builder, buggyDesign, { pos: [15, 10], battery_Wh: 300 }),
    // Hoarder: 1 battery bank with 1000 Wh liquid energy (far less than Builder's total embodied hardware).
    make('h-bank', hoarder, bankDesign, { kind: 'placement', pos: [150, 0], battery_Wh: 1000 }),
    // TieA & TieB: identical single buggy with 100 Wh.
    make('ta-buggy', tieA, buggyDesign, { pos: [310, 10], battery_Wh: 100 }),
    make('tb-buggy', tieB, buggyDesign, { pos: [460, 10], battery_Wh: 100 }),
  );
  recordGroundwork(h.store.econ, { plot: plotBuilder.id, owner: builder.id, mJ: 25_000_000 });

  // site_balances MUST preserve membership: only Hoarder has a bank/title account!
  const balances = reads.balances('jezero');
  assert.equal(balances.balances.length, 1, 'site_balances preserves bank/title-only membership');
  assert.equal(balances.balances[0].owner.id, hoarder.id);
  assertNetWorthIdentity(balances.balances[0], 'site_balances-hoarder');
  assert.equal(balances.total_net_worth_J, balances.balances[0].net_worth_J);

  // site_leaderboard includes all 5 non-reserved participants, excludes FOUNDER & PUBLIC.
  const board = reads.leaderboard('jezero');
  assert.equal(board.site, 'jezero');
  assert.equal(board.count, 5);
  assert.equal(board.after, null);
  assert.equal(board.leaderboard.length, 5);
  assert.ok(!board.leaderboard.some((r) => r.player === founder.id || r.player === commons.id), 'excludes FOUNDER and PUBLIC');

  for (const row of board.leaderboard) assertNetWorthIdentity(row, `leaderboard-${row.name}`);

  // Infrastructure-heavy Builder (with 0 liquid_bank_J) beats Hoarder!
  assert.equal(board.leaderboard[0].rank, 1);
  assert.equal(board.leaderboard[0].player, builder.id);
  assert.equal(board.leaderboard[0].name, 'Builder');
  assert.equal(board.leaderboard[0].liquid_bank_J, 0);
  assert.ok(board.leaderboard[0].net_worth_J > board.leaderboard[1].net_worth_J);

  // Check descending sort & deterministic tie-breaking between TieA and TieB.
  for (let i = 1; i < board.leaderboard.length; i++) {
    assert.equal(board.leaderboard[i].rank, i + 1);
    assert.ok(board.leaderboard[i - 1].net_worth_J >= board.leaderboard[i].net_worth_J);
  }
  const tieRows = board.leaderboard.filter((r) => r.player === tieA.id || r.player === tieB.id);
  assert.equal(tieRows.length, 2);
  assert.equal(tieRows[0].net_worth_J, tieRows[1].net_worth_J);
  assert.ok(tieRows[0].player < tieRows[1].player, 'ties break deterministically by player ID ascending');

  // Squatter (plot only) is last with 0 net_worth_J.
  assert.equal(board.leaderboard.at(-1).player, squatter.id);
  assert.equal(board.leaderboard.at(-1).net_worth_J, 0);

  // Total net worth equals sum of all leaderboard rows.
  assert.equal(
    board.total_net_worth_J,
    board.leaderboard.reduce((sum, r) => sum + r.net_worth_J, 0),
  );

  // Cursor pagination: after=2 skips first 2 ranks and returns ranks 3..5.
  const page2 = reads.leaderboard('jezero', 2);
  assert.deepEqual(page2.leaderboard.map((r) => [r.rank, r.player]), board.leaderboard.slice(2).map((r) => [r.rank, r.player]));
  assert.equal(page2.after, null);

  // Refusals on bad site / bad cursor.
  assert.throws(() => reads.leaderboard('phobos'), { message: 'bad_site' });
  assert.throws(() => reads.leaderboard('jezero', -1), { message: 'bad_input' });
  assert.throws(() => reads.leaderboard('jezero', 'nope'), { message: 'bad_input' });

  // Multi-page pagination (> ECON_PAGE.leaderboard players).
  const extras = [];
  for (let i = 0; i < ECON_PAGE.leaderboard; i++) {
    const p = h.player(`Extra${i}`);
    h.plot(p, [1000 + i * 150, 0]);
    extras.push(p);
  }
  const firstPage = reads.leaderboard('jezero');
  assert.equal(firstPage.count, 5 + extras.length);
  assert.equal(firstPage.leaderboard.length, ECON_PAGE.leaderboard);
  assert.equal(firstPage.after, ECON_PAGE.leaderboard);
  const restPage = reads.leaderboard('jezero', firstPage.after);
  assert.equal(restPage.leaderboard.length, 5);
  assert.equal(restPage.leaderboard[0].rank, ECON_PAGE.leaderboard + 1);
  assert.equal(restPage.after, null);
});

test('HTTP, MCP, holdings, and /api/me agree on net_worth_J and assets_breakdown', async (t) => {
  const { h, market } = await openHarness(t);
  const adaKey = makeKey();
  const boKey = makeKey();
  const ada = h.store.createPlayer('Ada', adaKey.keyHash);
  const bo = h.store.createPlayer('Bo', boKey.keyHash);
  const plotAda = h.plot(ada, [0, 0]);
  h.plot(bo, [150, 0]);

  const bankDesign = h.design('battery-bank.json');
  const solarDesign = h.design('solar-array.json');
  const buggyDesign = h.shipped('starter-buggy.json');

  const adaSolar = make('ada-solar', ada, solarDesign, { kind: 'placement', pos: [20, 0] });
  adaSolar.soil_mJ = 250_000;
  h.add(
    make('ada-bank', ada, bankDesign, { kind: 'placement', pos: [0, 0], battery_Wh: 3000 }),
    adaSolar,
    make('ada-buggy', ada, buggyDesign, { pos: [10, 10], battery_Wh: 150 }),
    // Bo has NO bank, only physical assets.
    make('bo-solar', bo, solarDesign, { kind: 'placement', pos: [150, 0] }),
    make('bo-buggy', bo, buggyDesign, { pos: [160, 10], battery_Wh: 250 }),
  );
  recordGroundwork(h.store.econ, { plot: plotAda.id, owner: ada.id, mJ: 12_000_000 });
  market.write.post(ada, {
    kind: 'buy',
    site: 'jezero',
    design_id: buggyDesign.id,
    price_J: 500_000,
    expires: h.time + 3_600_000,
  });

  const srv = await startOpenServer(t, h);
  const adaToken = adaKey.token;
  const boToken = boKey.token;
  const adaMcp = await srv.mcp(adaToken);
  const anonMcp = await srv.mcp();

  // 1. balance_get (HTTP & MCP)
  const httpBal = await srv.json('/api/balances/me', { token: adaToken });
  const mcpBal = data(await adaMcp.call('balance_get', { owner: 'me' }));
  assert.deepEqual(mcpBal, httpBal);
  const adaJezero = httpBal.balances.find((b) => b.site === 'jezero');
  assertNetWorthIdentity(adaJezero, 'http-balance-ada');
  assert.equal(adaJezero.escrow_J, 500_000);
  assert.ok(Array.isArray(adaJezero.banks) && adaJezero.banks.length === 1, 'legacy banks field preserved');

  // 2. site_balances (HTTP & MCP) — preserves Ada-only membership (Bo has no bank/title).
  const httpBalances = await srv.json('/api/sites/jezero/balances');
  const mcpBalances = data(await anonMcp.call('site_balances', { site: 'jezero' }));
  assert.deepEqual(mcpBalances, httpBalances);
  assert.equal(httpBalances.balances.length, 1);
  assert.equal(httpBalances.balances[0].net_worth_J, adaJezero.net_worth_J);
  assert.deepEqual(httpBalances.balances[0].assets_breakdown, adaJezero.assets_breakdown);
  assert.equal(httpBalances.total_net_worth_J, adaJezero.net_worth_J);

  // 3. holdings (HTTP & MCP)
  const httpHoldings = await srv.json('/api/sites/jezero/holdings', { token: adaToken });
  const mcpHoldings = data(await adaMcp.call('market_list', { site: 'jezero', book: 'holdings' }));
  assert.deepEqual(mcpHoldings, httpHoldings);
  assert.equal(httpHoldings.net_worth_J, adaJezero.net_worth_J);
  assert.equal(httpHoldings.liquid_bank_J, adaJezero.liquid_bank_J);
  assert.equal(httpHoldings.escrow_J, adaJezero.escrow_J);
  assert.equal(httpHoldings.assets_embodied_J, adaJezero.assets_embodied_J);
  assert.deepEqual(httpHoldings.assets_breakdown, adaJezero.assets_breakdown);
  assert.equal(httpHoldings.balance.net_worth_J, adaJezero.net_worth_J);

  // 4. site_leaderboard (HTTP & MCP) — includes BOTH Ada and bankless Bo!
  const httpBoard = await srv.json('/api/sites/jezero/leaderboard');
  const mcpBoard = data(await anonMcp.call('site_leaderboard', { site: 'jezero' }));
  assert.deepEqual(mcpBoard, httpBoard);
  assert.equal(httpBoard.count, 2);
  const adaRow = httpBoard.leaderboard.find((r) => r.player === ada.id);
  const boRow = httpBoard.leaderboard.find((r) => r.player === bo.id);
  assert.ok(adaRow && boRow);
  assert.equal(adaRow.net_worth_J, adaJezero.net_worth_J);
  assert.deepEqual(adaRow.assets_breakdown, adaJezero.assets_breakdown);
  assert.equal(boRow.liquid_bank_J, 0);
  assert.ok(boRow.net_worth_J > 0);
  assertNetWorthIdentity(boRow, 'http-leaderboard-bo');

  // 5. /api/me (GET & PATCH) in open mode exposes per-site and total net_worth_J matching balance_get.
  const adaMe = await srv.json('/api/me', { token: adaToken });
  assert.equal(adaMe.player.id, ada.id);
  assert.equal(adaMe.net_worth_J, adaJezero.net_worth_J);
  assert.equal(adaMe.net_worth.net_worth_J, adaJezero.net_worth_J);
  assert.equal(adaMe.net_worth.sites.jezero.net_worth_J, adaJezero.net_worth_J);
  assert.deepEqual(adaMe.net_worth.assets_breakdown, adaJezero.assets_breakdown);

  const boMe = await srv.json('/api/me', { token: boToken });
  assert.equal(boMe.net_worth_J, boRow.net_worth_J);
  assert.equal(boMe.net_worth.sites.jezero.net_worth_J, boRow.net_worth_J);
  assert.equal(boMe.net_worth.sites.korolev.net_worth_J, 0);

  const patchedMe = await srv.json('/api/me', { method: 'PATCH', token: adaToken, body: { site: 'jezero' } });
  assert.equal(patchedMe.net_worth_J, adaJezero.net_worth_J);

  // Refusals via HTTP & MCP for leaderboard.
  assert.deepEqual(await srv.json('/api/sites/phobos/leaderboard', {}, 404), { error: 'bad_site' });
  assert.deepEqual(await srv.json('/api/sites/jezero/leaderboard?after=bad', {}, 400), { error: 'bad_input' });
  const badMcp = await anonMcp.call('site_leaderboard', { site: 'phobos' });
  assert.ok(badMcp.isError);
  assert.deepEqual(data(badMcp), { error: 'bad_site' });
});
