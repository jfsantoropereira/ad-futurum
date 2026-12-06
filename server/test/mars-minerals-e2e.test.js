// Live HTTP + MCP + real NASA terrain + SQLite legacy compatibility E2E test
// for Mars mineral prospecting and resource-aware mining.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MINERAL_KEYS, oreFractions, oreMassKg } from '../../shared/resources.js';
import { createSiteMineralMap } from '../../shared/terrain/minerals.js';
import { loadElevation } from '../elevation.js';
import { fixture } from './fixture.js';
import { harness, make } from './world-fixture.js';

async function connectMcp(url, token) {
  const client = new Client({ name: 'minerals-e2e', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(
    new URL(url + '/mcp'),
    token ? { requestInit: { headers: { Authorization: 'Bearer ' + token } } } : undefined,
  ));
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    return { text, data: res.isError ? null : JSON.parse(text), error: Boolean(res.isError) };
  };
  return { client, call };
}

test('live HTTP + MCP server on real Jezero and Korolev terrain: site_minerals, terrain_scan, catalog', { timeout: 60000 }, async (t) => {
  const providers = await loadElevation(undefined, undefined, 'open');
  const server = await fixture(t, { worldProviders: providers, env: { ...process.env, ADF_WORLD: 'open' } });
  const { token } = await server.signup('PROSPECTOR');
  const { client, call } = await connectMcp(server.url(), token);
  t.after(() => client.close());

  // 1. Catalog exposes the 7 canonical minerals over both HTTP and MCP.
  const httpCatalog = await server.json('/api/catalog');
  assert.deepEqual(Object.keys(httpCatalog.minerals), MINERAL_KEYS);
  const mcpCatalog = await call('catalog');
  assert.equal(mcpCatalog.error, false);
  assert.deepEqual(Object.keys(mcpCatalog.data.minerals), MINERAL_KEYS);

  // 2. MCP site_minerals on Korolev vs Jezero reflects NASA mineralogy.
  const korolevIce = await call('site_minerals', {
    site: 'korolev',
    pos: [0, 0],
    radius_m: 6000,
    step_m: 1000,
    depth_m: 0.5,
    mineral: 'water_ice',
  });
  assert.equal(korolevIce.error, false, korolevIce.text);
  assert.equal(korolevIce.data.site, 'korolev');
  assert.ok(korolevIce.data.zones.length >= 4);
  assert.ok(korolevIce.data.grid.count_x <= 25 && korolevIce.data.grid.count_z <= 25);
  assert.ok(korolevIce.data.grid.hotspots.length > 0);
  const topKorolevIce = korolevIce.data.grid.hotspots[0].fraction;
  assert.ok(topKorolevIce > 0.8, `Korolev central dome ice hotspot should exceed 0.8, got ${topKorolevIce}`);

  const jezeroCarb = await call('site_minerals', {
    site: 'jezero',
    mineral: 'carbonate',
    depth_m: 0.5,
  });
  assert.equal(jezeroCarb.error, false, jezeroCarb.text);
  assert.equal(jezeroCarb.data.site, 'jezero');
  assert.ok(jezeroCarb.data.zones.some((z) => z.id === 'marginal_carbonate_unit'));
  assert.ok(jezeroCarb.data.grid.hotspots[0].fraction > 0.35, `Jezero carbonate hotspot=${jezeroCarb.data.grid.hotspots[0].fraction}`);

  const jezeroIce = await call('site_minerals', { site: 'jezero', mineral: 'water_ice', depth_m: 0.5 });
  assert.equal(jezeroIce.error, false);
  assert.ok(jezeroIce.data.grid.hotspots[0].fraction < 0.03, `Jezero should be water-ice poor, got ${jezeroIce.data.grid.hotspots[0].fraction}`);

  // Invalid mineral key & invalid site are cleanly refused.
  const badMineral = await call('site_minerals', { site: 'jezero', mineral: 'unobtainium' });
  assert.equal(badMineral.error, true);
  assert.ok(badMineral.text.includes('bad_input'), badMineral.text);

  const badSite = await call('site_minerals', { site: 'olympus' });
  assert.equal(badSite.error, true);
  assert.ok(badSite.text.includes('bad_site') || badSite.text.includes('bad_input'), badSite.text);

  // 3. HTTP GET /api/sites/:site/minerals returns matching contract.
  const httpKorolev = await server.json('/api/sites/korolev/minerals?mineral=water_ice&depth_m=0.5&x=0&z=0&radius_m=4000&step_m=1000');
  assert.equal(httpKorolev.site, 'korolev');
  assert.ok(httpKorolev.grid.hotspots[0].fraction > 0.8);

  const httpJezero = await server.json('/api/sites/jezero/minerals?mineral=clay_phyllosilicate&depth_m=0.5');
  assert.equal(httpJezero.site, 'jezero');
  assert.ok(httpJezero.grid.hotspots[0].fraction > 0.3);

  // 4. Upgraded terrain_scan over MCP and HTTP keeps cells backward-compatible and adds assay + depth_profile.
  const scanDefault = await call('terrain_scan', { site: 'korolev', pos: [0, 0], count: 5, spacing_m: 1 });
  assert.equal(scanDefault.error, false, JSON.stringify(scanDefault.data));
  assert.equal(scanDefault.data.cells.length, 25);
  assert.ok(Array.isArray(scanDefault.data.cells[0]) && scanDefault.data.cells[0].length === 2);
  assert.ok(scanDefault.data.mineral_assay && typeof scanDefault.data.mineral_assay.bulk_density_kg_m3 === 'number');
  assert.deepEqual(scanDefault.data.depth_profile.map((d) => d.depth_m), [0, 0.25, 0.75, 1.5]);
  assert.equal(scanDefault.data.cell_minerals, undefined);

  const scanFull = await call('terrain_scan', {
    site: 'jezero',
    pos: [-4200, -1200],
    count: 5,
    spacing_m: 1,
    include_minerals: true,
    depth_m: 0.5,
  });
  assert.equal(scanFull.error, false, JSON.stringify(scanFull.data));
  assert.equal(scanFull.data.cells.length, 25);
  assert.equal(scanFull.data.cell_minerals.length, 25);
  assert.equal(scanFull.data.mineral_assay.zone, 'western_delta_fan');
  assert.ok(scanFull.data.mineral_assay.fractions.clay_phyllosilicate > 0.3);

  const httpScan = await server.json('/api/sites/korolev/scan?x=0&z=0&count=3&spacing_m=1&minerals=1&depth_m=0.5');
  assert.equal(httpScan.cells.length, 9);
  assert.equal(httpScan.cell_minerals.length, 9);
  assert.ok(httpScan.mineral_assay.fractions.water_ice > 0.35);
});

test('live world engine: legacy SQLite row without ore loads cleanly and spoil scan reflects dumped minerals', { timeout: 120000 }, async (t) => {
  const jezeroMinerals = createSiteMineralMap('jezero');
  const h = await harness(t, {
    provider: { heightAt: () => 0, materialAt: () => 'regolith', lat: 18, lon: 77, name: 'flat-jezero', version: '1', minerals: jezeroMinerals },
  });
  const ann = h.player('Ann');
  // Grant a plot on the Jezero marginal carbonate unit (-5800, -4800) and one on basaltic floor (3500, 1500).
  h.plot(ann, [-5800, -4800]);
  h.plot(ann, [3500, 1500]);
  const diggerDesign = h.design('starter-digger.json');

  // 1. Legacy SQLite row with soil: [0.1, 0.4] and NO ore field, reloaded through SQLite!
  const legacyThing = make('legacy-digger', ann, diggerDesign, { pos: [3500, 1500] });
  legacyThing.state.soil = [0.1, 0.4];
  delete legacyThing.state.ore;
  h.add(legacyThing);
  h.close();
  await h.open();

  const legacyRead = h.world.get('legacy-digger', ann);
  assert.equal(legacyRead.state.load_m3, 0.5);
  assert.equal(legacyRead.state.load_kg, 750, 'legacy row keeps exact 1500 kg/m3 load_kg after SQLite reload');
  assert.equal('ore' in legacyRead.state, false, 'legacy row does not fabricate ore on read');

  // Legacy machine dumps cleanly and empties without error or negative mass.
  h.world.command(ann, 'legacy-digger', { kind: 'dump', pos: [3506, 1500], radius_m: 3 });
  await h.until(() => h.world.get('legacy-digger', ann).thing.status === 'stopped', 600000, 2000);
  const afterLegacyDump = h.world.get('legacy-digger', ann).state;
  assert.equal(afterLegacyDump.load_m3, 0);
  assert.equal(afterLegacyDump.load_kg, 0);
  assert.equal('ore' in afterLegacyDump, false);

  // 2. Dig at Jezero carbonate margin -> inspect state.ore -> reload SQLite -> dump -> terrain_scan sees reworked spoil!
  h.add(make('miner', ann, diggerDesign, { pos: [-5810, -4800] }));
  h.world.program(ann, 'miner', [
    { kind: 'dig', from: [-5804, -4804], to: [-5796, -4796], depth_m: 0.5, on_full: 'next' },
  ]);
  await h.until(() => h.world.get('miner', ann).thing.status === 'stopped', 1800000, 5000);

  const minerBeforeRestart = h.world.get('miner', ann).state;
  h.close();
  await h.open();
  const minerState = h.world.get('miner', ann).state;
  assert.ok(minerState.load_m3 > 0.2, `miner dug ${minerState.load_m3} m3`);
  assert.deepEqual(minerState.ore, minerBeforeRestart.ore, 'ore survives SQLite restart intact');
  assert.ok(Math.abs(minerState.load_kg - oreMassKg(minerState.ore)) < 1e-6);
  const dugFracs = oreFractions(minerState.ore);
  assert.ok(dugFracs.carbonate > 0.25, `margin dig should be carbonate-rich, got ${dugFracs.carbonate}`);

  // site_things also exposes state.ore for the machine.
  const nearby = h.world.near('jezero', minerState.pos, 32);
  const minerNear = nearby.things.find((row) => row.thing.id === 'miner');
  assert.ok(minerNear?.state?.ore, 'site_things exposes state.ore');
  assert.deepEqual(minerNear.state.ore, minerState.ore);

  // Dump the carbonate load nearby, restart SQLite, and scan the spoil pile with terrain_scan!
  h.world.command(ann, 'miner', { kind: 'dump', pos: [-5814, -4810], radius_m: 3 });
  await h.until(() => h.world.get('miner', ann).thing.status === 'stopped', 600000, 2000);
  assert.equal(h.world.get('miner', ann).state.load_m3, 0);
  h.close();
  await h.open();

  const spoilScan = h.world.scan('jezero', [-5814, -4810], 11, 0.5, undefined, { include_minerals: true });
  const reworkedCells = spoilScan.cell_minerals.filter((c) => c.reworked_spoil);
  assert.ok(reworkedCells.length > 0, 'terrain_scan detects reworked spoil cells after dump & SQLite restart');
  assert.ok(reworkedCells.some((c) => c.fractions.carbonate > 0.25), 'spoil scan retains dumped carbonate composition');
});
