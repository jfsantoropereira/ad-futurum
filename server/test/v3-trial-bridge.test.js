// End-to-end verification of the V3 pre-trial bridge:
// 1. adf/1 rover & methalox flyer through design_validate -> design_save -> manifest_add -> landShips -> world + MuJoCo ML endpoint + thermal + flights
// 2. Site-scoped ADF_THERMAL_AUTO=korolev (only korolev ticks; jezero untouched)
// 3. Catalog V3 metadata (thermal_materials, isru_thermal, adf1)
import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fixture } from './fixture.js';
import { parseThermalAutoSites, isThermalAutoEnabledForSite } from '../v3/orch3-thermal.js';
import { close as closeOrch1 } from '../v3/orch1-export.js';

const flat = { heightAt: () => 0, materialAt: () => 'regolith', lat: 72.77, lon: 164.58, name: 'flat', version: '1' };

const ADF1_ROVER = {
  format: 'adf/1',
  name: 'Korolev V3 Digger',
  kind: 'vehicle',
  params: { wr: 0.4, ww: 0.3 },
  links: [
    {
      id: 'chassis',
      root: true,
      pos: [0, 0.75, 0],
      solids: [
        { id: 'hull', material: 'aluminum', cad: { op: 'shell', thickness: 0.008, target: { op: 'box', size: [1.8, 0.5, 1.1] } } },
        { id: 'mli', material: 'insulation', cad: { op: 'shell', thickness: 0.03, target: { op: 'box', size: [1.88, 0.58, 1.18] } } },
      ],
    },
    { id: 'w_fl', solids: [{ id: 't_fl', material: 'aluminum', cad: { op: 'shell', thickness: 0.01, target: { op: 'cylinder', radius: '$wr', height: '$ww', rot: [90, 0, 0] } } }] },
    { id: 'w_fr', solids: [{ id: 't_fr', material: 'aluminum', cad: { op: 'shell', thickness: 0.01, target: { op: 'cylinder', radius: '$wr', height: '$ww', rot: [90, 0, 0] } } }] },
    { id: 'w_rl', solids: [{ id: 't_rl', material: 'aluminum', cad: { op: 'shell', thickness: 0.01, target: { op: 'cylinder', radius: '$wr', height: '$ww', rot: [90, 0, 0] } } }] },
    { id: 'w_rr', solids: [{ id: 't_rr', material: 'aluminum', cad: { op: 'shell', thickness: 0.01, target: { op: 'cylinder', radius: '$wr', height: '$ww', rot: [90, 0, 0] } } }] },
  ],
  joints: [
    { id: 'j_fl', type: 'continuous', parent: 'chassis', child: 'w_fl', parent_pos: [0.75, -0.35, -0.75], child_pos: [0, 0, 0], axis: [0, 0, 1], actuator: { mode: 'velocity', power_w: 1200, max_effort: 120 } },
    { id: 'j_fr', type: 'continuous', parent: 'chassis', child: 'w_fr', parent_pos: [0.75, -0.35, 0.75], child_pos: [0, 0, 0], axis: [0, 0, 1], actuator: { mode: 'velocity', power_w: 1200, max_effort: 120 } },
    { id: 'j_rl', type: 'continuous', parent: 'chassis', child: 'w_rl', parent_pos: [-0.75, -0.35, -0.75], child_pos: [0, 0, 0], axis: [0, 0, 1], actuator: { mode: 'velocity', power_w: 1200, max_effort: 120 } },
    { id: 'j_rr', type: 'continuous', parent: 'chassis', child: 'w_rr', parent_pos: [-0.75, -0.35, 0.75], child_pos: [0, 0, 0], axis: [0, 0, 1], actuator: { mode: 'velocity', power_w: 1200, max_effort: 120 } },
  ],
  components: [
    { id: 'wd_fl', type: 'wheel_drive', link: 'w_fl', joint: 'j_fl', radius: '$wr', width: '$ww', power_w: 1200 },
    { id: 'wd_fr', type: 'wheel_drive', link: 'w_fr', joint: 'j_fr', radius: '$wr', width: '$ww', power_w: 1200 },
    { id: 'wd_rl', type: 'wheel_drive', link: 'w_rl', joint: 'j_rl', radius: '$wr', width: '$ww', power_w: 1200 },
    { id: 'wd_rr', type: 'wheel_drive', link: 'w_rr', joint: 'j_rr', radius: '$wr', width: '$ww', power_w: 1200 },
    { id: 'hop', type: 'hopper_bay', link: 'chassis', pos: [-0.1, 0.45, 0], size: [1.0, 0.4, 0.8] },
    { id: 'scp', type: 'scoop_edge', link: 'chassis', pos: [1.0, -0.45, 0], width: 0.9, depth: 0.15, power_w: 800 },
    { id: 'batt', type: 'battery', link: 'chassis', size: [0.8, 0.3, 0.6], chem: 'lfp' },
    { id: 'cpu', type: 'computer', link: 'chassis', size: [0.25, 0.15, 0.25], power_w: 40 },
    { id: 'dish', type: 'starlink', link: 'chassis', pos: [0, 0.68, 0] },
    { id: 'htr', type: 'heater', link: 'chassis', power_w: 1500, min_temp_k: 258 },
    { id: 'rad', type: 'radiator', link: 'chassis', pos: [0, 0.3, -0.25], area_m2: 0.5 },
  ],
};

const ADF1_FLYER = {
  format: 'adf/1',
  name: 'Korolev V3 Hopper',
  kind: 'flyer',
  links: [
    {
      id: 'body',
      root: true,
      pos: [0, 1.5, 0],
      solids: [
        { id: 'shell', material: 'aluminum', cad: { op: 'shell', thickness: 0.006, target: { op: 'cylinder', radius: 0.75, height: 1.8 } } },
        { id: 'mli', material: 'insulation', cad: { op: 'shell', thickness: 0.03, target: { op: 'cylinder', radius: 0.79, height: 1.86 } } },
      ],
    },
  ],
  joints: [],
  components: [
    { id: 'eng', type: 'thruster', link: 'body', pos: [0, -0.95, 0], thrust_n: 18000, isp_s: 350 },
    { id: 'lox', type: 'tank', link: 'body', pos: [0, 0.35, 0], radius: 0.5, height: 1.2, fluid: 'oxygen', material: 'aluminum', prop_mass_kg: 700 },
    { id: 'ch4', type: 'tank', link: 'body', pos: [0, -0.35, 0], radius: 0.45, height: 1.0, fluid: 'methane', material: 'aluminum', prop_mass_kg: 200 },
    { id: 'leg1', type: 'landing_leg', link: 'body', pos: [0.7, -1.1, 0], height: 0.9, radius: 0.05, material: 'titanium' },
    { id: 'leg2', type: 'landing_leg', link: 'body', pos: [-0.35, -1.1, 0.6], height: 0.9, radius: 0.05, material: 'titanium' },
    { id: 'leg3', type: 'landing_leg', link: 'body', pos: [-0.35, -1.1, -0.6], height: 0.9, radius: 0.05, material: 'titanium' },
    { id: 'leg4', type: 'landing_leg', link: 'body', pos: [0, -1.1, -0.7], height: 0.9, radius: 0.05, material: 'titanium' },
    { id: 'batt', type: 'battery', link: 'body', size: [0.3, 0.25, 0.3], chem: 'lfp' },
    { id: 'cpu', type: 'computer', link: 'body', size: [0.2, 0.15, 0.2], power_w: 35 },
    { id: 'dish', type: 'starlink', link: 'body', pos: [0, 0.95, 0] },
    { id: 'htr', type: 'heater', link: 'body', power_w: 1200, min_temp_k: 258 },
  ],
};

test('parseThermalAutoSites supports off, on/all, and site-scoped lists', () => {
  assert.deepEqual(parseThermalAutoSites(undefined), { enabled: false, sites: [] });
  assert.deepEqual(parseThermalAutoSites('off'), { enabled: false, sites: [] });
  assert.deepEqual(parseThermalAutoSites('on'), { enabled: true, sites: null });
  assert.deepEqual(parseThermalAutoSites('korolev'), { enabled: true, sites: ['korolev'] });
  assert.deepEqual(parseThermalAutoSites('korolev, jezero'), { enabled: true, sites: ['korolev', 'jezero'] });
  assert.equal(isThermalAutoEnabledForSite('korolev', 'korolev'), true);
  assert.equal(isThermalAutoEnabledForSite('korolev', 'jezero'), false);
  assert.equal(isThermalAutoEnabledForSite('on', 'jezero'), true);
  assert.equal(isThermalAutoEnabledForSite('off', 'korolev'), false);
});

test('adf/1 rover and flyer flow end-to-end via MCP: validate -> save -> manifest -> land -> world/ML/thermal/flight', { timeout: 60000 }, async (t) => {
  process.env.ADF_WORLD = 'open';
  process.env.ADF_THERMAL_AUTO = 'korolev';
  t.after(async () => {
    delete process.env.ADF_WORLD;
    delete process.env.ADF_THERMAL_AUTO;
    await closeOrch1?.().catch?.(() => {});
  });

  const server = await fixture(t);
  const { token } = await server.signup('V3BRIDGE');
  const client = new Client({ name: 'v3-bridge-test', version: '1' });
  const baseUrl = typeof server.url === 'function' ? server.url() : server.url;
  await client.connect(new StreamableHTTPClientTransport(new URL(baseUrl + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }));
  t.after(() => client.close());

  const callJson = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    assert.ok(!res.isError, `${name} failed: ${res.content?.[0]?.text}`);
    return res.structuredContent ?? JSON.parse(res.content[0].text);
  };

  // 1. Catalog exposes V3 thermal & adf1 metadata
  const cat = await callJson('catalog');
  assert.ok(cat.thermal_materials?.insulation, 'catalog includes thermal_materials');
  assert.ok(cat.isru_thermal?.smelter, 'catalog includes isru_thermal');
  assert.ok(cat.adf1?.formats?.includes('adf/1'), 'catalog includes adf1 metadata');

  // 2. Validate & save adf/1 rover
  const valRover = await callJson('design_validate', { design: ADF1_ROVER });
  assert.equal(valRover.ok, true);
  assert.equal(valRover.can_ship, true);
  assert.equal(valRover.perf.wheels, 4);
  assert.ok(valRover.perf.top_speed_mps > 0.5, `expected rover speed > 0.5, got ${valRover.perf.top_speed_mps}`);
  assert.ok(valRover.perf.hopper_m3 > 0.2);

  const savedRover = await callJson('design_save', { design: ADF1_ROVER });
  assert.match(savedRover.id, /^[a-f0-9]{12}$/);

  // 3. Validate & save adf/1 methalox flyer
  const valFlyer = await callJson('design_validate', { design: ADF1_FLYER });
  assert.equal(valFlyer.ok, true);
  assert.equal(valFlyer.can_ship, true);
  assert.ok(valFlyer.v3?.propulsion?.has_propulsion);
  assert.ok(valFlyer.perf.twr_mars >= 1.25);

  const savedFlyer = await callJson('design_save', { design: ADF1_FLYER });
  assert.match(savedFlyer.id, /^[a-f0-9]{12}$/);

  // 4. Choose korolev & load both adf/1 designs on Ship 1
  await callJson('site_choose', { site: 'korolev', ship: 1 });
  const addRover = await callJson('manifest_add', { design_id: savedRover.id, count: 1, ship: 1 });
  assert.equal(addRover.placements_count, 1);
  const addFlyer = await callJson('manifest_add', { design_id: savedFlyer.id, count: 1, ship: 1 });
  assert.equal(addFlyer.placements_count, 2);

  // 5. Close server, land Ship 1 onto Korolev using the real tools/trial/land.mjs script, and restart
  await client.close();
  await server.close();
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const path = await import('node:path');
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const landOut = execFileSync(process.execPath, [
    path.join(repoRoot, 'tools/trial/land.mjs'),
    '--root', repoRoot,
    '--data', path.join(server.dir, 'data'),
    '--accounts', 'V3BRIDGE',
    '--ship', '1',
  ], { encoding: 'utf8' });
  assert.match(landOut, /Audit: ok=true violations=0/, landOut);
  assert.match(landOut, /-> korolev spot/, landOut);

  await server.start();
  const client2 = new Client({ name: 'v3-bridge-test-post', version: '1' });
  const baseUrl2 = typeof server.url === 'function' ? server.url() : server.url;
  await client2.connect(new StreamableHTTPClientTransport(new URL(baseUrl2 + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }));
  t.after(() => client2.close());
  const callJson2 = async (name, args = {}) => {
    const res = await client2.callTool({ name, arguments: args });
    assert.ok(!res.isError, `${name} failed: ${res.content?.[0]?.text}`);
    return res.structuredContent ?? JSON.parse(res.content[0].text);
  };

  // 6. Verify landed machines in world, ML endpoint, thermal, and flight_plan
  const list = await callJson2('machines_list', {});
  const rows = list.machines ?? list.things ?? [];
  assert.equal(rows.length, 2, `expected 2 landed machines, got ${JSON.stringify(list)}`);
  const roverRow = rows.find((x) => (x.thing ?? x).design_id === savedRover.id);
  const flyerRow = rows.find((x) => (x.thing ?? x).design_id === savedFlyer.id);
  assert.ok(roverRow, 'adf/1 rover landed as machine');
  assert.ok(flyerRow, 'adf/1 flyer landed as machine');
  const roverThing = roverRow.thing ?? roverRow;
  const flyerThing = flyerRow.thing ?? flyerRow;

  // Rover can drive via machine_command
  const [rx, rz] = (roverRow.state ?? roverThing.state).pos;
  const cmdRes = await callJson2('machine_command', { id: roverThing.id, action: { kind: 'go_to', pos: [rx + 5, rz] } });
  assert.ok((cmdRes.thing?.id ?? cmdRes.id) === roverThing.id);

  // ML endpoint exposes adf/1 actuators
  const ml = await callJson2('machine_ml_endpoint', { id: roverThing.id });
  assert.equal(ml.actuators.length, 4, 'adf/1 rover exposes all 4 wheel actuators');

  // Thermal reports Korolev site and insulated rover
  const siteTh = await callJson2('site_thermal', { site: 'korolev' });
  assert.equal(siteTh.site, 'korolev');
  const roverTh = await callJson2('machine_thermal', { id: roverThing.id });
  assert.equal(roverTh.id, roverThing.id);
  assert.equal(roverTh.thermal.insulated, true);
  assert.equal(roverTh.thermal.heater_max_W, 1500);
  assert.equal(roverTh.thermal.radiator_area_m2, 0.5);
  assert.ok(Number.isFinite(roverTh.thermal.temp_K));

  // Flyer can plan a local hop on Korolev (dry-run with methalox propellant quote)
  const [fx, fz] = (flyerRow.state ?? flyerThing.state).pos;
  const fp = await callJson2('flight_plan', {
    flyer_id: flyerThing.id,
    to_site: 'korolev',
    to_pos: [fx + 100, fz],
    lox_kg: 100,
    ch4_kg: 30,
  });
  assert.equal(fp.ok, true, `expected flyer local hop ok: ${JSON.stringify(fp)}`);
  assert.ok(fp.takeoff_twr >= 1.25);
  assert.ok(fp.burn_lox_kg > 0 && fp.burn_ch4_kg > 0);
});
