// Prospecting: the scanner's mineral assay under a grid, and the site_minerals tool and route
// wired through to the stage with the arguments an agent gave and nothing it did not.
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MINERAL_KEYS, MINERALS, bulkDensityOf, normalizeFractions } from '../../shared/resources.js';
import { createSiteMineralMap } from '../../shared/terrain/minerals.js';
import { createGround } from '../../shared/ground.js';
import { LATTICE_M, lattice, testTerrain } from '../../shared/sim/terrain.js';
import { handleMcp } from '../mcp.js';
import { READ_CEILING } from '../read-budget.js';
import { mountWorldApi } from '../world-api.js';
import { READ_TOOLS, toolsFor } from '../world-mode.js';
import { makeScanner, scanGrid, SCAN } from '../world-scan.js';
import { fixture, makeTestReadBudget } from './fixture.js';

const provider = testTerrain({ material: 'regolith' });
const jezero = createSiteMineralMap('jezero');
const korolev = createSiteMineralMap('korolev');
// Ground with nothing edited, a cut, or spoil where the test says.
const plain = ({ material = 'regolith', cut = () => 0, spoil = null } = {}) => ({
  materialAt: () => material,
  layersAt: (x, z) => { const c = cut(x, z); return c ? [-c] : undefined; },
  editedIn: () => false,
  ...(spoil && { spoilAt: spoil }),
});
const sumOf = (f) => MINERAL_KEYS.reduce((s, k) => s + f[k], 0);

test('without a mineral map the scanner assays nothing and its cells are as before', () => {
  const scanner = makeScanner(provider);
  const grid = scanGrid([10, -6], 5, 1, SCAN);
  assert.equal(scanner.assay(grid, plain()), null);
  assert.equal(scanner.assay(grid, plain(), { include_minerals: true }), null);
  const cells = scanner.cells(grid, plain());
  assert.equal(cells.length, 25);
  for (const cell of cells) assert.deepEqual(cell, [0, 'regolith']);
});

test('assay: the centre mix, a four-depth profile, and per-cell minerals only when asked', () => {
  const scanner = makeScanner(provider, jezero);
  const grid = scanGrid([-4200, -1200], 5, 2, SCAN);
  const cx = (grid.gx0 + ((grid.count - 1) * grid.step) / 2) * LATTICE_M, cz = (grid.gz0 + ((grid.count - 1) * grid.step) / 2) * LATTICE_M;
  const out = scanner.assay(grid, plain());
  assert.deepEqual(Object.keys(out).sort(), ['depth_profile', 'mineral_assay']);
  assert.deepEqual(out.mineral_assay, jezero.sampleAt(cx, cz, 0, 'regolith'));
  assert.equal(out.mineral_assay.zone, 'western_delta_fan');
  assert.ok(Math.abs(sumOf(out.mineral_assay.fractions) - 1) < 1e-12);
  assert.deepEqual(out.depth_profile.map(({ depth_m }) => depth_m), [0, 0.25, 0.75, 1.5]);
  assert.deepEqual(out.depth_profile, jezero.profileAt(cx, cz, [0, 0.25, 0.75, 1.5], 'regolith'));

  const deep = scanner.assay(grid, plain(), { depth_m: 1.2 });
  assert.deepEqual(deep.mineral_assay, jezero.sampleAt(cx, cz, 1.2, 'regolith'));

  const full = scanner.assay(grid, plain(), { include_minerals: true, depth_m: 0.5 });
  assert.equal(full.cell_minerals.length, 25);
  for (let j = 0; j < 5; j++) for (let i = 0; i < 5; i++) {
    const x = (grid.gx0 + i * grid.step) * LATTICE_M, z = (grid.gz0 + j * grid.step) * LATTICE_M, s = jezero.sampleAt(x, z, 0.5, 'regolith');
    const cm = full.cell_minerals[j * 5 + i];
    assert.equal(cm.dominant, s.dominant);
    assert.equal(cm.bulk_density_kg_m3, Math.round(s.bulk_density_kg_m3 * 10) / 10);
    assert.ok(Math.abs(sumOf(cm.fractions) - 1) < 1e-12);
    assert.equal(cm.water_ice, cm.fractions.water_ice);
    for (const k of MINERAL_KEYS) assert.ok(Math.abs(cm.fractions[k] - s.fractions[k]) <= 2e-4);
  }
});

test('a cut is read from its floor, and dumped soil reads as the spoil it holds', () => {
  const scanner = makeScanner(provider, korolev);
  const grid = scanGrid([0, 0], 3, 1, SCAN);
  const cx = (grid.gx0 + grid.step) * LATTICE_M, cz = (grid.gz0 + grid.step) * LATTICE_M;
  const cut = scanner.assay(grid, plain({ material: 'ice_cemented', cut: () => 0.8 }), { depth_m: 0.2 });
  assert.deepEqual(cut.mineral_assay, korolev.sampleAt(cx, cz, 1.0, 'ice_cemented'));
  assert.deepEqual(cut.depth_profile.map((d) => d.depth_m), [0, 0.25, 0.75, 1.5]);
  assert.deepEqual(cut.depth_profile.map((d) => d.below_virgin_m), [0.8, 1.05, 1.55, 2.3]);

  const spoil = normalizeFractions({ regolith_basalt: 0.3, water_ice: 0.5, iron_oxide: 0.2 });
  const spoilAt = (x, z) => x === cx && z === cz ? spoil : null;
  const dumped = scanner.assay(grid, plain({ spoil: spoilAt }), { include_minerals: true });
  assert.deepEqual(dumped.mineral_assay, { zone: 'spoil_pile', depth_band: 'surface', bulk_density_kg_m3: bulkDensityOf(spoil), fractions: spoil,
    dominant: 'water_ice', overburden_frac: 0, reworked_spoil: true });
  assert.equal(dumped.cell_minerals[4].dominant, 'water_ice');
  assert.equal(dumped.cell_minerals[4].water_ice, 0.5);
  assert.equal(dumped.cell_minerals[4].reworked_spoil, true);
  assert.equal(dumped.cell_minerals[0].reworked_spoil, undefined);
  // Below the surface the spoil is not what is asked about: the map is.
  const under = scanner.assay(grid, plain({ spoil: spoilAt }), { depth_m: 0.5 });
  assert.equal(under.mineral_assay.reworked_spoil, undefined);
  assert.deepEqual(under.mineral_assay, korolev.sampleAt(cx, cz, 0.5, 'regolith'));
});

test('the provider can carry the map, and the engine ground answers what the assay asks of it', () => {
  const scanner = makeScanner({ ...provider, minerals: jezero });
  const ground = createGround(lattice(provider));
  const grid = scanGrid([3500, 1500], 3, 0.25, SCAN);
  const out = scanner.assay(grid, ground, { include_minerals: true });
  assert.equal(out.mineral_assay.zone, 'maaz_basalt_floor');
  assert.equal(out.cell_minerals.length, 9);
  for (const cell of out.cell_minerals) assert.ok(MINERAL_KEYS.includes(cell.dominant) && cell.bulk_density_kg_m3 > 900);
});

test('site_minerals is a read in founder and open mode, with its own ceiling, and the catalog keys are the minerals', () => {
  assert.ok(READ_TOOLS.includes('site_minerals'));
  assert.ok(toolsFor('founder').includes('site_minerals') && toolsFor('open').includes('site_minerals'));
  assert.ok(!toolsFor('off').includes('site_minerals'));
  assert.equal(READ_CEILING.minerals, 60);
  assert.deepEqual(Object.keys(MINERALS), MINERAL_KEYS);
});

// A stage that records what it is asked.
function recorder(mode = 'founder') {
  const calls = [];
  return {
    calls, enabled: true, mode,
    scan: (...args) => { calls.push(['scan', ...args]); return { cells: [], mineral_assay: { zone: 'z' } }; },
    minerals: (...args) => { calls.push(['minerals', ...args]); return { site: args[0], zones: [], grid: { cells: [] } }; },
  };
}
const pass = (_req, _res, next) => next();

async function serve(t, stage, mcp) {
  const app = express();
  if (mcp) {
    app.post('/mcp', express.json(), (req, res, next) => handleMcp(req, res, {
      auth: { player: { id: 'p1', name: 'P1' } }, game: {}, rate: () => {}, reads: makeTestReadBudget(), stage, catalog: {},
      guide: { topics: [{ id: 'start', about: 'x' }], read: () => '' }, publicUrl: 'http://localhost', active: () => true,
    }).catch(next));
  } else {
    mountWorldApi(app, stage, { auth: pass, visitor: pass, player: () => null, limit: () => pass, parse: express.json(), reads: makeTestReadBudget() });
  }
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).json({ error: error.message }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('HTTP: the minerals route passes only the parameters given, and the scan its mineral options', async (t) => {
  const stage = recorder();
  const url = await serve(t, stage);
  const get = async (route) => { const r = await fetch(url + route); assert.equal(r.status, 200, route); return r.json(); };

  assert.deepEqual(await get('/api/sites/jezero/minerals'), { site: 'jezero', zones: [], grid: { cells: [] } });
  await get('/api/sites/korolev/minerals?x=100&z=-50&radius_m=400&step_m=40&depth_m=1.5&mineral=water_ice');
  await get('/api/sites/jezero/minerals?bbox=-5000,-2000,-3000,0');
  assert.deepEqual(stage.calls.splice(0), [
    ['minerals', 'jezero', {}],
    ['minerals', 'korolev', { pos: [100, -50], radius_m: 400, step_m: 40, depth_m: 1.5, mineral: 'water_ice' }],
    ['minerals', 'jezero', { bbox: [-5000, -2000, -3000, 0] }],
  ]);

  await get('/api/sites/jezero/scan?x=1&z=2&count=5&spacing_m=1');
  await get('/api/sites/jezero/scan?x=1&z=2&count=5&spacing_m=1&minerals=1');
  await get('/api/sites/jezero/scan?x=1&z=2&count=5&spacing_m=1&include_minerals=true&depth_m=0.75');
  await get('/api/sites/jezero/scan?x=1&z=2&depth_m=2');
  assert.deepEqual(stage.calls.splice(0), [
    ['scan', 'jezero', [1, 2], 5, 1, SCAN],
    ['scan', 'jezero', [1, 2], 5, 1, SCAN, { include_minerals: true }],
    ['scan', 'jezero', [1, 2], 5, 1, SCAN, { include_minerals: true, depth_m: 0.75 }],
    ['scan', 'jezero', [1, 2], undefined, undefined, SCAN, { depth_m: 2 }],
  ]);
});

test('HTTP: with the engine off the minerals route answers world_off', async (t) => {
  const url = await serve(t, { enabled: false, mode: 'off' });
  const r = await fetch(url + '/api/sites/jezero/minerals');
  assert.equal(r.status, 404);
  assert.deepEqual(await r.json(), { error: 'world_off' });
});

test('MCP: site_minerals and terrain_scan show plain schemas and pass only what was given', async (t) => {
  const stage = recorder();
  const url = await serve(t, stage, true);
  const client = new Client({ name: 'minerals-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp')));
  t.after(() => client.close());
  const tools = Object.fromEntries((await client.listTools()).tools.map((tool) => [tool.name, tool]));

  const minerals = tools.site_minerals;
  assert.ok(minerals, 'site_minerals is listed');
  assert.equal(minerals.annotations?.readOnlyHint, true);
  assert.match(minerals.description, /jezero or korolev/);
  const ms = minerals.inputSchema;
  assert.equal(ms.type, 'object');
  assert.deepEqual(ms.required, ['site']);
  assert.deepEqual(Object.keys(ms.properties).sort(), ['bbox', 'depth_m', 'mineral', 'pos', 'radius_m', 'site', 'step_m']);
  assert.deepEqual(ms.properties.mineral.enum, MINERAL_KEYS);
  assert.equal(ms.properties.bbox.minItems, 4);
  assert.equal(ms.properties.bbox.maxItems, 4);
  for (const [name, prop] of Object.entries(ms.properties)) {
    assert.ok(typeof prop.description === 'string' && prop.description, name + ' has a description');
    assert.ok(typeof prop.type === 'string', name + ' has one type');
  }
  const scan = tools.terrain_scan.inputSchema;
  assert.deepEqual(Object.keys(scan.properties).sort(), ['count', 'depth_m', 'include_minerals', 'pos', 'site', 'spacing_m']);
  assert.equal(scan.properties.include_minerals.type, 'boolean');
  assert.match(tools.terrain_scan.description, /mineral_assay/);

  const call = async (name, args) => {
    const out = await client.callTool({ name, arguments: args });
    assert.ok(!out.isError, name + ': ' + out.content?.[0]?.text);
    return JSON.parse(out.content[0].text);
  };
  await call('site_minerals', { site: 'jezero' });
  await call('site_minerals', { site: 'korolev', pos: [10, 20], radius_m: 300, step_m: 25, depth_m: 1, mineral: 'water_ice' });
  await call('site_minerals', { site: 'jezero', bbox: [0, 0, 100, 100] });
  await call('terrain_scan', { site: 'jezero', pos: [1, 2], count: 3 });
  await call('terrain_scan', { site: 'jezero', pos: [1, 2], count: 3, include_minerals: true, depth_m: 0.5 });
  assert.deepEqual(stage.calls, [
    ['minerals', 'jezero', {}],
    ['minerals', 'korolev', { pos: [10, 20], radius_m: 300, step_m: 25, depth_m: 1, mineral: 'water_ice' }],
    ['minerals', 'jezero', { bbox: [0, 0, 100, 100] }],
    ['scan', 'jezero', [1, 2], 3, undefined, SCAN, {}],
    ['scan', 'jezero', [1, 2], 3, undefined, SCAN, { include_minerals: true, depth_m: 0.5 }],
  ]);
});

test('the catalog lists the seven minerals', async (t) => {
  const server = await fixture(t);
  const catalog = await server.json('/api/catalog');
  assert.deepEqual(Object.keys(catalog.minerals), MINERAL_KEYS);
  assert.deepEqual(catalog.minerals.water_ice, JSON.parse(JSON.stringify(MINERALS.water_ice)));
  for (const k of MINERAL_KEYS) assert.ok(catalog.minerals[k].formula && catalog.minerals[k].bulk_density > 0 && catalog.minerals[k].color);
});
