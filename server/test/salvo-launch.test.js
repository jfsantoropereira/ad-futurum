import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { makeDesign } from '../input.js';
import { openStore } from '../storage.js';
import { fixture } from './fixture.js';

const ADMIN_KEY = 'salvo-launch-test-admin-key-0123456789';

const bankDesign = () => ({
  format: 'adf/0',
  name: 'Salvo Bank',
  kind: 'structure',
  parts: [
    { type: 'box', pos: [0, 0.25, 0], size: [1.2, 0.5, 1.2], material: 'aluminum' },
    { type: 'battery', pos: [0, 0.85, 0], size: [0.9, 0.7, 0.9], chem: 'lfp' },
  ],
});

async function waitUntil(fn, timeoutMs = 8000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  if (lastError) throw lastError;
  throw new Error('waitUntil timed out');
}

test('empty salvo launch is refused with 400 nothing_to_launch over HTTP and MCP', async (t) => {
  const f = await fixture(t, { env: { ADF_ADMIN_KEY: ADMIN_KEY } });
  const { token } = await f.signup('Empty Pilot');

  const httpRes = await f.json('/api/ships/launch', { method: 'POST', token }, 400);
  assert.equal(httpRes.error, 'nothing_to_launch');

  const client = new Client({ name: 'salvo-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(f.url() + '/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  t.after(() => client.close());
  await client.connect(transport);

  const mcpRes = await client.callTool({ name: 'ships_launch', arguments: {} });
  assert.equal(mcpRes.isError, true);
  assert.equal(mcpRes.structuredContent.error, 'nothing_to_launch');
});

test('HTTP & MCP salvo launch lock manifests, retire unused ships, expose non-colliding world transits, and enforce cooldown + live admin config', async (t) => {
  const f = await fixture(t, {
    env: {
      ADF_ADMIN_KEY: ADMIN_KEY,
      ADF_LAUNCH_COOLDOWN_DAYS: '7',
      ADF_TRANSIT_SECONDS: '300',
    },
  });

  // Verify launch-config admin auth + seeded env values.
  assert.equal((await f.request('/api/admin/launch-config')).status, 401);
  assert.equal((await f.request('/api/admin/launch-config', { token: 'wrong-key' })).status, 401);
  const initialCfg = await f.json('/api/admin/launch-config', { token: ADMIN_KEY });
  assert.deepEqual(initialCfg, { cooldown_days: 7, transit_seconds: 300 });

  // Player 1 launches via HTTP; Player 2 launches via MCP.
  const p1 = await f.signup('Salvo Alpha');
  const p2 = await f.signup('Salvo Beta');
  const saved1 = await f.json('/api/designs', { method: 'POST', token: p1.token, body: { design: bankDesign() } });
  const saved2 = await f.json('/api/designs', { method: 'POST', token: p2.token, body: { design: bankDesign() } });

  // Load ship 1 (jezero) and ship 2 (korolev) for Alpha; leave ship 3 empty.
  await f.json('/api/manifest/items', { method: 'POST', token: p1.token, body: { ship: 1, design_id: saved1.id, add: 1 } });
  await f.json('/api/ships/2', { method: 'PATCH', token: p1.token, body: { site: 'korolev' } });
  await f.json('/api/manifest/items', { method: 'POST', token: p1.token, body: { ship: 2, design_id: saved1.id, add: 1 } });

  // Load ship 1 (jezero) for Beta.
  await f.json('/api/manifest/items', { method: 'POST', token: p2.token, body: { ship: 1, design_id: saved2.id, add: 1 } });

  // Launch Alpha via HTTP.
  const launch1 = await f.json('/api/ships/launch', { method: 'POST', token: p1.token });
  assert.equal(launch1.salvo, 1);
  assert.deepEqual(launch1.launched.map(({ number, site, status }) => [number, site, status]), [
    [1, 'jezero', 'in_transit'],
    [2, 'korolev', 'in_transit'],
  ]);
  assert.deepEqual(launch1.unused, [3]);
  assert.equal(launch1.transit_seconds, 300);
  assert.equal(launch1.lands_at_ms - launch1.launched_at_ms, 300000);
  assert.equal(launch1.cooldown.active, true);
  assert.equal(launch1.cooldown.cooldown_days, 7);

  // Manifest edits on in-transit ship fail with 409 ship_in_transit; unused ship fails with 409 launch_cooldown.
  const editTransit = await f.json('/api/manifest/items', {
    method: 'POST', token: p1.token, body: { ship: 1, design_id: saved1.id, add: 1 },
  }, 409);
  assert.equal(editTransit.error, 'ship_in_transit');

  const siteTransit = await f.json('/api/ships/1', { method: 'PATCH', token: p1.token, body: { site: 'korolev' } }, 409);
  assert.equal(siteTransit.error, 'ship_in_transit');

  const editUnused = await f.json('/api/manifest/items', {
    method: 'POST', token: p1.token, body: { ship: 3, design_id: saved1.id, add: 1 },
  }, 409);
  assert.equal(editUnused.error, 'launch_cooldown');
  assert.equal(editUnused.cooldown_days, 7);
  assert.ok(editUnused.next_salvo_at_ms > Date.now());

  // Launching again during cooldown fails with 409 launch_cooldown and payload fields.
  const relaunch = await f.json('/api/ships/launch', { method: 'POST', token: p1.token }, 409);
  assert.equal(relaunch.error, 'launch_cooldown');
  assert.equal(relaunch.cooldown_days, 7);
  assert.equal(typeof relaunch.next_salvo_at, 'string');
  assert.equal(typeof relaunch.next_salvo_at_ms, 'number');

  // Launch Beta via MCP ships_launch.
  const client = new Client({ name: 'salvo-beta', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(f.url() + '/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${p2.token}` } },
  });
  t.after(() => client.close());
  await client.connect(transport);

  const mcpLaunch = await client.callTool({ name: 'ships_launch', arguments: {} });
  assert.equal(mcpLaunch.isError, undefined);
  const launch2 = JSON.parse(mcpLaunch.content[0].text);
  assert.equal(launch2.salvo, 1);
  assert.equal(launch2.launched.length, 1);
  assert.deepEqual(launch2.unused, [2, 3]);

  // GET /api/world exposes transits[] and launch_config with non-colliding Jezero spots.
  const world = await f.json('/api/world');
  assert.deepEqual(world.launch_config, { cooldown_days: 7, transit_seconds: 300 });
  assert.equal(world.transits.length, 3);
  const jezeroTransits = world.transits.filter((tr) => tr.site === 'jezero');
  assert.equal(jezeroTransits.length, 2);
  assert.notEqual(jezeroTransits[0].spot, jezeroTransits[1].spot, 'concurrent in-transit ships must not collide on the same spot');
  for (const tr of world.transits) {
    assert.equal(typeof tr.ship_id, 'string');
    assert.equal(typeof tr.number, 'number');
    assert.equal(tr.salvo, 1);
    assert.equal(typeof tr.owner_id, 'string');
    assert.equal(typeof tr.owner, 'string');
    assert.equal(typeof tr.launched_at, 'string');
    assert.equal(typeof tr.launched_at_ms, 'number');
    assert.equal(typeof tr.lands_at, 'string');
    assert.equal(typeof tr.lands_at_ms, 'number');
    assert.equal(typeof tr.spot, 'number');
    assert.ok(Array.isArray(tr.target_pos) && tr.target_pos.length === 2);
  }

  // Live PATCH /api/admin/launch-config shortens cooldown dynamically without restart -> provisions salvo 2 immediately.
  const patched = await f.json('/api/admin/launch-config', {
    method: 'PATCH', token: ADMIN_KEY, body: { cooldown_days: 0, transit_seconds: 120 },
  });
  assert.deepEqual(patched, { cooldown_days: 0, transit_seconds: 120 });

  const shipsAfter = await f.json('/api/ships', { token: p1.token });
  assert.equal(shipsAfter.cooldown.active, false);
  assert.equal(shipsAfter.ships.length, 3);
  assert.deepEqual(shipsAfter.ships.map(({ salvo, number, status, pieces }) => [salvo, number, status, pieces]), [
    [2, 1, 'loading', 0],
    [2, 2, 'loading', 0],
    [2, 3, 'loading', 0],
  ]);

  // Verify salvo 1 rows remain intact in SQLite alongside salvo 2.
  const db = new DatabaseSync(path.join(f.dir, 'data', 'adf.db'), { readOnly: true });
  const allAlphaShips = db.prepare('SELECT salvo, number, status FROM ships WHERE account_id = ? ORDER BY salvo, number').all(p1.player.id);
  db.close();
  assert.equal(allAlphaShips.length, 6);
  assert.deepEqual(allAlphaShips.slice(0, 3).map((r) => [r.salvo, r.number, r.status]), [
    [1, 1, 'in_transit'],
    [1, 2, 'in_transit'],
    [1, 3, 'unused'],
  ]);
});

test('5-min (configurable 1s) per-ship arrival lands on Mars with 30% battery and survives server restart mid-transit', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, {
    env: {
      ADF_WORLD: 'open',
      ADF_LANDING: 'on',
      ADF_ADMIN_KEY: ADMIN_KEY,
      ADF_TRANSIT_SECONDS: '1',
      ADF_LAUNCH_COOLDOWN_DAYS: '7',
    },
  });

  // 1) Normal live arrival landing (1 s transit).
  const p1 = await f.signup('Arrival Pilot');
  const d1 = await f.json('/api/designs', { method: 'POST', token: p1.token, body: { design: bankDesign() } });
  await f.json('/api/manifest/items', { method: 'POST', token: p1.token, body: { ship: 1, design_id: d1.id, add: 1 } });
  const launched1 = await f.json('/api/ships/launch', { method: 'POST', token: p1.token });
  assert.equal(launched1.launched.length, 1);

  const landed1 = await waitUntil(async () => {
    const res = await f.json('/api/ships', { token: p1.token });
    return res.ships[0].landed ? res.ships[0] : null;
  });
  assert.equal(landed1.status, 'landed');
  assert.ok(landed1.plot_id);
  assert.equal(landed1.landing_plot.status, 'landed');

  // Verify battery landed on Mars at ~30% capacity on its plot.
  const [cx1, cz1] = landed1.landing_plot.centre;
  const things1 = await f.json(`/api/sites/jezero/things?x=${cx1}&z=${cz1}&radius_m=100`);
  const myBanks = things1.things.filter(({ thing }) => thing.owner?.id === p1.player.id && thing.design_id === d1.id);
  assert.equal(myBanks.length, 1);
  const expectedCapJ = d1.stats.perf.battery_Wh * 3600;
  const balances1 = await f.json(`/api/balances/${p1.player.id}`);
  const jezeroBal = balances1.balances.find((b) => b.site === 'jezero');
  assert.ok(jezeroBal && jezeroBal.bank_J > 0);
  const soc = jezeroBal.bank_J / expectedCapJ;
  assert.ok(Math.abs(soc - 0.3) < 0.02, `expected ~30% battery SoC, got ${soc}`);

  // World transits cleared after landing.
  const worldAfter1 = await f.json('/api/world');
  assert.equal(worldAfter1.transits.length, 0);

  // 2) Server restart mid-transit: overdue ship lands immediately on boot and stays idempotent.
  await f.json('/api/admin/launch-config', { method: 'PATCH', token: ADMIN_KEY, body: { transit_seconds: 2 } });
  const p2 = await f.signup('Restart Pilot');
  const d2 = await f.json('/api/designs', { method: 'POST', token: p2.token, body: { design: bankDesign() } });
  await f.json('/api/manifest/items', { method: 'POST', token: p2.token, body: { ship: 1, design_id: d2.id, add: 1 } });
  const launched2 = await f.json('/api/ships/launch', { method: 'POST', token: p2.token });
  assert.equal(launched2.launched[0].status, 'in_transit');

  // Shut down server while ship 2 is in transit and wait until lands_at is overdue.
  await f.close();
  const waitMs = Math.max(50, launched2.lands_at_ms - Date.now() + 150);
  await new Promise((r) => setTimeout(r, waitMs));

  // Reboot server: overdue transit must land automatically on startup.
  await f.start();
  const landed2 = await waitUntil(async () => {
    const res = await f.json('/api/ships', { token: p2.token });
    return res.ships[0].landed ? res.ships[0] : null;
  });
  assert.equal(landed2.status, 'landed');
  assert.notEqual(landed2.landing_plot.spot, landed1.landing_plot.spot);

  // Restart once more to verify idempotency (no duplicate things or crashes).
  await f.close();
  await f.start();
  const [cx2, cz2] = landed2.landing_plot.centre;
  const things2 = await f.json(`/api/sites/jezero/things?x=${cx2}&z=${cz2}&radius_m=100`);
  assert.equal(things2.things.filter(({ thing }) => thing.owner?.id === p2.player.id && thing.design_id === d2.id).length, 1);
  const things1After = await f.json(`/api/sites/jezero/things?x=${cx1}&z=${cz1}&radius_m=100`);
  assert.equal(things1After.things.filter(({ thing }) => thing.owner?.id === p1.player.id && thing.design_id === d1.id).length, 1);

  // Shorten cooldown live -> p1 gets salvo 2 and can land a second salvo while salvo 1 stays intact.
  await f.json('/api/admin/launch-config', { method: 'PATCH', token: ADMIN_KEY, body: { cooldown_days: 0, transit_seconds: 1 } });
  const salvo2Ready = await f.json('/api/ships', { token: p1.token });
  assert.equal(salvo2Ready.ships[0].salvo, 2);
  await f.json('/api/admin/launch-config', { method: 'PATCH', token: ADMIN_KEY, body: { cooldown_days: 7 } });
  await f.json('/api/manifest/items', { method: 'POST', token: p1.token, body: { ship: 1, design_id: d1.id, add: 1 } });
  const launchedSalvo2 = await f.json('/api/ships/launch', { method: 'POST', token: p1.token });
  assert.equal(launchedSalvo2.salvo, 2);
  const landedSalvo2 = await waitUntil(async () => {
    const res = await f.json('/api/ships', { token: p1.token });
    return res.ships[0].salvo === 2 && res.ships[0].landed ? res.ships[0] : null;
  });
  assert.equal(landedSalvo2.status, 'landed');
  assert.notEqual(landedSalvo2.plot_id, landed1.plot_id);
  assert.equal((await f.json('/api/ships', { token: p1.token })).cooldown.active, true);
});

test('legacy DB migration preserves ships/cargo/landings with salvo = 1 and seeds world_config from env', async (t) => {
  const parent = process.env.DATA_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(parent, 'adf-salvo-mig-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'adf.db');

  // Create a fresh DB, then downgrade ships/players/world_config to pre-salvo schema.
  let store = openStore(dir, 7);
  const player = store.createPlayer('Legacy Pilot');
  const design = makeDesign(bankDesign());
  const ship1Id = store.ship(player.id, 1).id;
  store.transaction(() => {
    store.putDesign(player.id, design);
    store.setCargo(ship1Id, design.id, -1, 2);
    store.recordShips(Date.now(), [{
      ship_id: ship1Id, owner: player, site: 'jezero', spot: 0,
      rect: [0, 0, 120, 120],
      things: [{ id: `land-${ship1Id}-ship`, design_id: design.id, pos: [60, 60], heading: 0 }],
      kept: [], unreached: [],
    }]);
  });
  store.close();

  const db = new DatabaseSync(file);
  db.exec('BEGIN IMMEDIATE');
  db.exec(`
    DROP TABLE IF EXISTS world_config;
    CREATE TABLE ships_legacy (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES players(id),
      number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 3), site TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'bay' CHECK (mode IN ('bay', 'pallets')),
      version INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, created_via TEXT NOT NULL,
      UNIQUE (account_id, number)
    ) STRICT;
    INSERT INTO ships_legacy SELECT id, account_id, number, site, mode, version, created_at, created_via FROM ships;
    CREATE TABLE ship_cargo_legacy (
      ship_id TEXT NOT NULL REFERENCES ships_legacy(id), design_id TEXT NOT NULL REFERENCES designs(id),
      slot INTEGER NOT NULL CHECK (slot >= -1), qty INTEGER NOT NULL,
      PRIMARY KEY (ship_id, design_id, slot)
    ) STRICT;
    INSERT INTO ship_cargo_legacy SELECT * FROM ship_cargo;
    DROP TABLE ship_cargo; DROP TABLE ships;
    ALTER TABLE ships_legacy RENAME TO ships;
    ALTER TABLE ship_cargo_legacy RENAME TO ship_cargo;
    CREATE INDEX ships_by_time ON ships(created_at);
    CREATE INDEX ship_cargo_by_design ON ship_cargo(design_id);
  `);
  db.exec('COMMIT');
  db.close();

  // Reopen with custom env vars: migration upgrades ships cleanly and seeds world_config.
  store = openStore(dir, 7, { ADF_LAUNCH_COOLDOWN_DAYS: '3.5', ADF_TRANSIT_SECONDS: '180' });
  t.after(() => store.close());
  assert.deepEqual(store.launchConfig(), { cooldown_days: 3.5, transit_seconds: 180 });
  const ships = store.ships(player.id);
  assert.equal(ships.length, 3);
  assert.deepEqual(ships.map(({ salvo, number, status, pieces }) => [salvo, number, status, pieces]), [
    [1, 1, 'landed', 2],
    [1, 2, 'loading', 0],
    [1, 3, 'loading', 0],
  ]);
  assert.ok(store.shipLanding(ship1Id));

  // Verify foreign key and integrity checks pass.
  const verify = new DatabaseSync(file, { readOnly: true });
  assert.deepEqual(verify.prepare('PRAGMA integrity_check').all().map((r) => ({ ...r })), [{ integrity_check: 'ok' }]);
  assert.deepEqual(verify.prepare('PRAGMA foreign_key_check').all(), []);
  verify.close();
});

test('pending on-demand transit never clobbers window close and window close never lands in-transit ships early', async (t) => {
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  const f = await fixture(t, {
    env: {
      ADF_WORLD: 'open',
      ADF_LANDING: 'on',
      ADF_ADMIN_KEY: ADMIN_KEY,
      ADF_TRANSIT_SECONDS: '4',
      ADF_LAUNCH_COOLDOWN_DAYS: '7',
    },
    worldProviders: new Map([['jezero', flat], ['korolev', flat]]),
    // Window closes in ~2.2 seconds: transit A lands BEFORE close (t+0.8s),
    // transit B lands AFTER close (t+4s), and unlaunched C lands AT window close (t+2.2s).
    windowDays: 2.2 / 86400,
  });

  const pA = await f.signup('Transit Before Close');
  const pB = await f.signup('Transit After Close');
  const pC = await f.signup('Window Close Pilot');
  const dA = await f.json('/api/designs', { method: 'POST', token: pA.token, body: { design: bankDesign() } });
  const dB = await f.json('/api/designs', { method: 'POST', token: pB.token, body: { design: bankDesign() } });
  const dC = await f.json('/api/designs', { method: 'POST', token: pC.token, body: { design: bankDesign() } });

  await f.json('/api/manifest/items', { method: 'POST', token: pA.token, body: { ship: 1, design_id: dA.id, add: 1 } });
  await f.json('/api/manifest/items', { method: 'POST', token: pB.token, body: { ship: 1, design_id: dB.id, add: 1 } });
  await f.json('/api/manifest/items', { method: 'POST', token: pC.token, body: { ship: 1, design_id: dC.id, add: 1 } });

  // Launch A with short 0.5s transit (arrives BEFORE window close)
  await f.json('/api/admin/launch-config', { method: 'PATCH', token: ADMIN_KEY, body: { transit_seconds: 0.5 } });
  await f.json('/api/ships/launch', { method: 'POST', token: pA.token });

  // Launch B with 4s transit (arrives AFTER window close)
  await f.json('/api/admin/launch-config', { method: 'PATCH', token: ADMIN_KEY, body: { transit_seconds: 4 } });
  const launchedB = await f.json('/api/ships/launch', { method: 'POST', token: pB.token });
  const bLandsAt = launchedB.lands_at_ms;
  const bSpot = launchedB.launched[0].spot;

  // 1. Wait for A to land before window close.
  const aLanded = await waitUntil(async () => {
    const res = await f.json('/api/ships', { token: pA.token });
    return res.ships[0].landed ? res.ships[0] : null;
  }, 5000);
  assert.equal(aLanded.status, 'landed');

  // 2. Wait for window close to complete and land unlaunched C.
  const cLanded = await waitUntil(async () => {
    const w = await f.json('/api/world');
    if (!w.landing.done) return null;
    const res = await f.json('/api/ships', { token: pC.token });
    return res.ships[0].landed ? res.ships[0] : null;
  }, 8000);
  assert.equal(cLanded.status, 'landed');

  // At the moment window close completes (well before B's ETA), B MUST still be in_transit and NOT landed early!
  if (Date.now() < bLandsAt - 400) {
    const bDuringWindow = await f.json('/api/ships', { token: pB.token });
    assert.equal(bDuringWindow.ships[0].status, 'in_transit', 'window close must not land in-transit ship B before its ETA');
    assert.equal(bDuringWindow.ships[0].landed, false);
  }
  // C must not have stolen B's reserved landing spot.
  assert.notEqual(cLanded.landing_plot.spot, bSpot, 'window close must not steal spot reserved for in-transit ship B');

  // 3. Wait for B to land at its own ETA on its reserved spot.
  const bLanded = await waitUntil(async () => {
    const res = await f.json('/api/ships', { token: pB.token });
    return res.ships[0].landed ? res.ships[0] : null;
  }, 8000);
  assert.equal(bLanded.status, 'landed');
  assert.equal(bLanded.landing_plot.spot, bSpot);
  assert.ok(bLanded.landed_at_ms >= bLandsAt - 50, `ship B landed early: ${bLanded.landed_at_ms} < ${bLandsAt}`);
});

test('window-landed or legacy 3-landed account enters cooldown and receives salvo 2 instead of stranding', async (t) => {
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  const f = await fixture(t, {
    env: {
      ADF_WORLD: 'open',
      ADF_LANDING: 'on',
      ADF_ADMIN_KEY: ADMIN_KEY,
      ADF_LAUNCH_COOLDOWN_DAYS: '7',
    },
    worldProviders: new Map([['jezero', flat], ['korolev', flat]]),
    windowDays: 0.8 / 86400,
  });

  const p = await f.signup('Legacy Three Landed');
  const d = await f.json('/api/designs', { method: 'POST', token: p.token, body: { design: bankDesign() } });
  for (const ship of [1, 2, 3]) {
    await f.json('/api/manifest/items', { method: 'POST', token: p.token, body: { ship, design_id: d.id, add: 1 } });
  }

  // Let the window close land all 3 ships with launched_at = null and last_launched_at = null.
  const afterWindow = await waitUntil(async () => {
    const res = await f.json('/api/ships', { token: p.token });
    return res.ships.every((s) => s.landed) ? res : null;
  }, 8000);
  assert.equal(afterWindow.ships.length, 3);
  assert.equal(afterWindow.cooldown.active, true, 'window-landed 3-ship account must enter cooldown instead of stranding');
  assert.ok(afterWindow.cooldown.next_salvo_at_ms > Date.now());

  // Once cooldown elapses (e.g. admin lowers cooldown_days to 0), salvo 2 is provisioned automatically.
  await f.json('/api/admin/launch-config', { method: 'PATCH', token: ADMIN_KEY, body: { cooldown_days: 0 } });
  const salvo2 = await f.json('/api/ships', { token: p.token });
  assert.equal(salvo2.ships.length, 3);
  assert.deepEqual(salvo2.ships.map((s) => [s.salvo, s.status]), [
    [2, 'loading'],
    [2, 'loading'],
    [2, 'loading'],
  ]);
  assert.ok(salvo2.ships[0].ship_id, 'GET /api/ships exposes ship_id for ?watch routing');
  // Manifest of salvo 2 carries salvo: 2 and id, starting fresh at version 0.
  const m2 = await f.json('/api/manifest?ship=1', { token: p.token });
  assert.equal(m2.version, 0);
  assert.equal(m2.ship.salvo, 2);
  assert.equal(m2.ship.id, salvo2.ships[0].ship_id);
});

test('target_pos matches landed Starship placement coordinates and launch-config rejects null/empty/boolean', async (t) => {
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  const f = await fixture(t, {
    env: {
      ADF_WORLD: 'open',
      ADF_LANDING: 'on',
      ADF_ADMIN_KEY: ADMIN_KEY,
      ADF_TRANSIT_SECONDS: '1',
      ADF_LAUNCH_COOLDOWN_DAYS: '7',
    },
    worldProviders: new Map([['jezero', flat], ['korolev', flat]]),
  });

  // Strict validation on PATCH /api/admin/launch-config
  for (const bad of [
    { cooldown_days: null },
    { cooldown_days: '' },
    { cooldown_days: '   ' },
    { cooldown_days: false },
    { cooldown_days: true },
    { transit_seconds: null },
    { transit_seconds: '' },
    { transit_seconds: false },
  ]) {
    await f.json('/api/admin/launch-config', { method: 'PATCH', token: ADMIN_KEY, body: bad }, 400);
  }
  const cfg = await f.json('/api/admin/launch-config', { token: ADMIN_KEY });
  assert.deepEqual(cfg, { cooldown_days: 7, transit_seconds: 1 });

  // Launch a ship and verify target_pos matches actual landed Starship placement within < 0.01 m.
  const p = await f.signup('Precision EDL');
  const d = await f.json('/api/designs', { method: 'POST', token: p.token, body: { design: bankDesign() } });
  await f.json('/api/manifest/items', { method: 'POST', token: p.token, body: { ship: 1, design_id: d.id, add: 1 } });

  const launched = await f.json('/api/ships/launch', { method: 'POST', token: p.token });
  const targetPos = launched.launched[0].target_pos;
  const shipId = launched.launched[0].ship_id;
  assert.ok(Array.isArray(targetPos) && targetPos.length === 2);

  const world = await f.json('/api/world');
  const worldTransit = world.transits.find((tr) => tr.ship_id === shipId);
  assert.deepEqual(worldTransit.target_pos, targetPos);

  const landed = await waitUntil(async () => {
    const res = await f.json('/api/ships', { token: p.token });
    return res.ships[0].landed ? res.ships[0] : null;
  }, 8000);
  const [cx, cz] = landed.landing_plot.centre;
  const { things } = await f.json(`/api/sites/jezero/things?x=${cx}&z=${cz}&radius_m=100`);
  const starshipThing = things.find(({ thing }) => thing.id === `land-${shipId}-ship`);
  assert.ok(starshipThing, 'landed Starship placement exists in world');
  const [sx, sz] = starshipThing.thing.state.pos;
  const dist = Math.hypot(sx - targetPos[0], sz - targetPos[1]);
  assert.ok(dist < 0.01, `target_pos ${JSON.stringify(targetPos)} should match landed Starship pos ${JSON.stringify([sx, sz])} (dist=${dist})`);
});

test('shortening transit_seconds preserves earlier ship announced spot and target_pos', async (t) => {
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  const f = await fixture(t, {
    env: {
      ADF_WORLD: 'open',
      ADF_LANDING: 'on',
      ADF_ADMIN_KEY: ADMIN_KEY,
      ADF_TRANSIT_SECONDS: '3',
      ADF_LAUNCH_COOLDOWN_DAYS: '7',
    },
    worldProviders: new Map([['jezero', flat], ['korolev', flat]]),
  });

  const pA = await f.signup('Early Launcher');
  const pB = await f.signup('Fast Launcher');
  const dA = await f.json('/api/designs', { method: 'POST', token: pA.token, body: { design: bankDesign() } });
  const dB = await f.json('/api/designs', { method: 'POST', token: pB.token, body: { design: bankDesign() } });
  await f.json('/api/manifest/items', { method: 'POST', token: pA.token, body: { ship: 1, design_id: dA.id, add: 1 } });
  await f.json('/api/manifest/items', { method: 'POST', token: pB.token, body: { ship: 1, design_id: dB.id, add: 1 } });

  const launchA = await f.json('/api/ships/launch', { method: 'POST', token: pA.token });
  const shipA = launchA.launched[0];

  // Admin shortens transit_seconds so Player B arrives BEFORE Player A.
  await f.json('/api/admin/launch-config', { method: 'PATCH', token: ADMIN_KEY, body: { transit_seconds: 1 } });
  const launchB = await f.json('/api/ships/launch', { method: 'POST', token: pB.token });
  const shipB = launchB.launched[0];

  assert.notDeepEqual(shipA.target_pos, shipB.target_pos, 'concurrent transits must reserve distinct spots');

  // Wait for both to land (B lands first, then A).
  const landedB = await waitUntil(async () => {
    const res = await f.json('/api/ships', { token: pB.token });
    return res.ships[0].landed ? res.ships[0] : null;
  }, 8000);
  const landedA = await waitUntil(async () => {
    const res = await f.json('/api/ships', { token: pA.token });
    return res.ships[0].landed ? res.ships[0] : null;
  }, 10000);

  for (const [label, launched, landed] of [['A', shipA, landedA], ['B', shipB, landedB]]) {
    const [cx, cz] = landed.landing_plot.centre;
    const { things } = await f.json(`/api/sites/jezero/things?x=${cx}&z=${cz}&radius_m=100`);
    const starshipThing = things.find(({ thing }) => thing.id === `land-${launched.ship_id}-ship`);
    assert.ok(starshipThing, `ship ${label} Starship exists in world`);
    const [sx, sz] = starshipThing.thing.state.pos;
    const dist = Math.hypot(sx - launched.target_pos[0], sz - launched.target_pos[1]);
    assert.ok(dist < 0.01, `ship ${label} landed at ${JSON.stringify([sx, sz])}, expected ${JSON.stringify(launched.target_pos)} (dist=${dist})`);
  }
});

test('terrain edge fallback matches target_pos and delayed window close excludes independent on-demand transits', async (t) => {
  const { landingSites, expectedShipPos } = await import('../landing.js');
  const sites = landingSites();
  const spot0 = sites.spots.jezero[0];
  const naivePos = expectedShipPos(spot0, 12.2, sites.towards.jezero);
  // Put a steep 50-degree cliff on the preferred-edge half of spot 0 so
  // layoutPlot must fall back to a flat edge for the rover to drive out.
  const vx = naivePos[0] - spot0[0], vz = naivePos[1] - spot0[1], vLen = Math.hypot(vx, vz) || 1;
  const cliffEdgeGround = {
    heightAt: (x, z) => Math.max(0, ((x - spot0[0]) * vx + (z - spot0[1]) * vz) / vLen + 10) * 1.2,
    materialAt: () => 'regolith',
    lat: 18, lon: 77, name: 'cliff-edge', version: '1',
  };
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  const f = await fixture(t, {
    env: {
      ADF_WORLD: 'open',
      ADF_LANDING: 'on',
      ADF_ADMIN_KEY: ADMIN_KEY,
      ADF_TRANSIT_SECONDS: '0.5',
      ADF_LAUNCH_COOLDOWN_DAYS: '7',
    },
    worldProviders: new Map([['jezero', cliffEdgeGround], ['korolev', flat]]),
    windowDays: 2.2 / 86400,
  });

  const pWindow = await f.signup('Window Holder');
  const pSalvo = await f.signup('OnDemand Rover');
  const dBank = await f.json('/api/designs', { method: 'POST', token: pWindow.token, body: { design: bankDesign() } });
  const { readFile } = await import('node:fs/promises');
  const roverJson = JSON.parse(await readFile(new URL('../../content/season0/pathfinder-rover.json', import.meta.url), 'utf8'));
  const dRover = await f.json('/api/designs', { method: 'POST', token: pSalvo.token, body: { design: roverJson } });
  await f.json('/api/manifest/items', { method: 'POST', token: pWindow.token, body: { ship: 1, design_id: dBank.id, add: 1 } });
  await f.json('/api/manifest/items', { method: 'POST', token: pSalvo.token, body: { ship: 1, design_id: dRover.id, add: 1 } });

  const launched = await f.json('/api/ships/launch', { method: 'POST', token: pSalvo.token });
  const salvoShip = launched.launched[0];

  // Wait for both the on-demand transit (at +0.5s) and the window close (at +2.2s) to land.
  const landedSalvo = await waitUntil(async () => {
    const res = await f.json('/api/ships', { token: pSalvo.token });
    return res.ships[0].landed ? res.ships[0] : null;
  }, 8000);
  const landedWin = await waitUntil(async () => {
    const w = await f.json('/api/world');
    if (!w.landing.done) return null;
    const res = await f.json('/api/ships', { token: pWindow.token });
    return res.ships[0].landed ? res.ships[0] : null;
  }, 10000);

  // 1) Edge fallback actually moved away from naive preferred edge AND target_pos matched < 0.01 m
  const [cx, cz] = landedSalvo.landing_plot.centre;
  const { things } = await f.json(`/api/sites/jezero/things?x=${cx}&z=${cz}&radius_m=100`);
  const starshipThing = things.find(({ thing }) => thing.id === `land-${salvoShip.ship_id}-ship`);
  assert.ok(starshipThing);
  const [sx, sz] = starshipThing.thing.state.pos;
  const shiftFromNaive = Math.hypot(sx - naivePos[0], sz - naivePos[1]);
  assert.ok(shiftFromNaive > 30, `expected terrain fallback away from preferred edge (shift=${shiftFromNaive})`);
  const dist = Math.hypot(sx - salvoShip.target_pos[0], sz - salvoShip.target_pos[1]);
  assert.ok(dist < 0.01, `expected exact target_pos match after edge fallback (dist=${dist})`);

  // 2) Window report excludes the independent on-demand salvo ship
  const worldState = await f.json('/api/world');
  const db = new DatabaseSync(path.join(f.dir, 'data', 'adf.db'), { readOnly: true });
  const winRow = db.prepare('SELECT json FROM landing_windows WHERE closes_at = ?').get(worldState.window.closes_at);
  db.close();
  assert.ok(winRow, 'window close record exists');
  const winRecord = JSON.parse(winRow.json);
  assert.ok(landedWin.ship_id, 'window ship has ship_id');
  assert.equal(winRecord.landed.includes(landedWin.ship_id), true, 'window report includes window ship');
  assert.equal(winRecord.landed.includes(salvoShip.ship_id), false, 'window report excludes independent on-demand transit');
});

test('expectedSpots skips terrain layoutPlot for loading ships and memoizes in-transit ship_pos across manifest edits', async (t) => {
  let heightCalls = 0;
  const countingGround = {
    heightAt: () => { heightCalls++; return 0; },
    materialAt: () => 'regolith',
    lat: 18, lon: 77, name: 'counting', version: '1',
  };
  const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat', version: '1' };
  const f = await fixture(t, {
    env: {
      ADF_WORLD: 'open',
      ADF_LANDING: 'on',
      ADF_ADMIN_KEY: ADMIN_KEY,
      ADF_TRANSIT_SECONDS: '300',
      ADF_LAUNCH_COOLDOWN_DAYS: '7',
    },
    worldProviders: new Map([['jezero', countingGround], ['korolev', flat]]),
  });

  const { readFile } = await import('node:fs/promises');
  const roverJson = JSON.parse(await readFile(new URL('../../content/season0/pathfinder-rover.json', import.meta.url), 'utf8'));

  // Create 8 players loading rovers onto Jezero ships (none launched yet).
  const players = [];
  for (let i = 0; i < 8; i++) {
    const p = await f.signup(`Perf Loader ${i}`);
    const d = await f.json('/api/designs', { method: 'POST', token: p.token, body: { design: roverJson } });
    await f.json('/api/manifest/items', { method: 'POST', token: p.token, body: { ship: 1, design_id: d.id, add: 1 } });
    players.push({ ...p, designId: d.id });
  }

  // Reset counter after world boot, then query /api/ships and /api/world with 8 loaded unlaunched rover ships.
  heightCalls = 0;
  await f.json('/api/ships', { token: players[0].token });
  await f.json('/api/world');
  assert.equal(heightCalls, 0, 'loading unlaunched ships must not run terrain layoutPlot');

  // Launch player 0's rover ship: terrain layoutPlot runs ONCE for the launched ship.
  const launched = await f.json('/api/ships/launch', { method: 'POST', token: players[0].token });
  assert.equal(launched.launched.length, 1);
  assert.ok(heightCalls > 0, 'launched in-transit rover ship computes terrain-exact ship_pos');

  // Now another player edits their manifest (bumping landingRevision) and queries /api/ships + /api/world:
  // the already-launched ship's terrain ship_pos must be reused from memoization with 0 terrain queries!
  heightCalls = 0;
  await f.json('/api/manifest/items', { method: 'POST', token: players[1].token, body: { ship: 2, design_id: players[1].designId, add: 1 } });
  await f.json('/api/ships', { token: players[1].token });
  const w = await f.json('/api/world');
  assert.equal(heightCalls, 0, 'manifest edits by other players must reuse memoized in-transit ship_pos');
  const tr = w.transits.find((x) => x.ship_id === launched.launched[0].ship_id);
  assert.deepEqual(tr.target_pos, launched.launched[0].target_pos);
});


