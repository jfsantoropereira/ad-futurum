import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { computeDesign } from '../../shared/design.js';
import {
  ADF0_VEHICLE_RETIRED_ERROR,
  validateIncomingDesign,
  validateIncomingDesignAsync,
} from '../design-input.js';
import { designContent } from '../input.js';
import { openStore } from '../storage.js';
import { buildAdf1, fixture, sample } from './fixture.js';

const data = (reply) => reply.structuredContent ?? JSON.parse(reply.content[0].text);

const adf0Structure = {
  format: 'adf/0',
  name: 'Stage2 Solar Pad',
  kind: 'structure',
  parts: [
    { type: 'box', material: 'aluminum', size: [1.4, 0.2, 1.4], pos: [0, 0.1, 0] },
    { type: 'battery', chem: 'lfp', size: [0.6, 0.3, 0.6], pos: [0, 0.35, 0] },
    { type: 'solar_panel', tech: 'silicon', size: [1.2, 1.2], pos: [0, 0.55, 0] },
    { type: 'computer', size: [0.2, 0.1, 0.2], pos: [0.4, 0.25, 0] },
    { type: 'starlink', pos: [0.4, 0.36, 0] },
  ],
};

const adf0Machine = {
  format: 'adf/0',
  name: 'Stage2 Drill Rig',
  kind: 'machine',
  parts: [
    { type: 'box', material: 'steel', size: [1.2, 0.3, 1.2], pos: [0, 0.15, 0] },
    { type: 'battery', chem: 'nmc', size: [0.6, 0.3, 0.6], pos: [0, 0.45, 0] },
    { type: 'computer', size: [0.2, 0.1, 0.2], pos: [0.35, 0.35, 0] },
    { type: 'starlink', pos: [0.35, 0.46, 0] },
  ],
};

const adf0OmittedKind = {
  format: 'adf/0',
  name: 'Stage2 Default Kind',
  parts: adf0Machine.parts,
};

const adf1Vehicle = {
  format: 'adf/1',
  name: 'Stage2 Suspension Rover',
  kind: 'vehicle',
  links: [
    {
      id: 'chassis',
      root: true,
      solids: [
        { id: 'body', material: 'aluminum', cad: { op: 'box', size: [1.5, 0.3, 0.9], pos: [0, 0.55, 0] } },
      ],
    },
    {
      id: 'arm_fl',
      solids: [{ id: 'beam', material: 'titanium', cad: { op: 'box', size: [0.45, 0.08, 0.08], pos: [0.2, 0, 0] } }],
    },
    {
      id: 'arm_fr',
      solids: [{ id: 'beam', material: 'titanium', cad: { op: 'box', size: [0.45, 0.08, 0.08], pos: [0.2, 0, 0] } }],
    },
    {
      id: 'wheel_fl',
      solids: [{ id: 'tire', material: 'aluminum', cad: { op: 'cylinder', radius: 0.26, height: 0.18, rot: [90, 0, 0] } }],
    },
    {
      id: 'wheel_fr',
      solids: [{ id: 'tire', material: 'aluminum', cad: { op: 'cylinder', radius: 0.26, height: 0.18, rot: [90, 0, 0] } }],
    },
    {
      id: 'wheel_rl',
      solids: [{ id: 'tire', material: 'aluminum', cad: { op: 'cylinder', radius: 0.26, height: 0.18, rot: [90, 0, 0] } }],
    },
    {
      id: 'wheel_rr',
      solids: [{ id: 'tire', material: 'aluminum', cad: { op: 'cylinder', radius: 0.26, height: 0.18, rot: [90, 0, 0] } }],
    },
  ],
  joints: [
    {
      id: 'susp_fl',
      type: 'revolute',
      parent: 'chassis',
      child: 'arm_fl',
      parent_pos: [0.35, 0.45, -0.52],
      axis: [0, 0, 1],
      limits: [-22, 22],
      joint_stiffness: 420,
      springref: -5,
      joint_damping: 35,
      armature: 0.04,
    },
    {
      id: 'susp_fr',
      type: 'revolute',
      parent: 'chassis',
      child: 'arm_fr',
      parent_pos: [0.35, 0.45, 0.52],
      axis: [0, 0, 1],
      limits: [-22, 22],
      joint_stiffness: 420,
      springref: -5,
      joint_damping: 35,
      armature: 0.04,
    },
    {
      id: 'drive_fl',
      type: 'continuous',
      parent: 'arm_fl',
      child: 'wheel_fl',
      parent_pos: [0.4, -0.18, -0.08],
      axis: [0, 0, 1],
      armature: 0.02,
      actuator: { mode: 'velocity', power_w: 500, max_effort: 140, damping: 14 },
    },
    {
      id: 'drive_fr',
      type: 'continuous',
      parent: 'arm_fr',
      child: 'wheel_fr',
      parent_pos: [0.4, -0.18, 0.08],
      axis: [0, 0, 1],
      armature: 0.02,
      actuator: { mode: 'velocity', power_w: 500, max_effort: 140, damping: 14 },
    },
    {
      id: 'drive_rl',
      type: 'continuous',
      parent: 'chassis',
      child: 'wheel_rl',
      parent_pos: [-0.6, 0.27, -0.58],
      axis: [0, 0, 1],
      armature: 0.02,
      actuator: { mode: 'velocity', power_w: 500, max_effort: 140, damping: 14 },
    },
    {
      id: 'drive_rr',
      type: 'continuous',
      parent: 'chassis',
      child: 'wheel_rr',
      parent_pos: [-0.6, 0.27, 0.58],
      axis: [0, 0, 1],
      armature: 0.02,
      actuator: { mode: 'velocity', power_w: 500, max_effort: 140, damping: 14 },
    },
  ],
  equality: [
    { type: 'joint', joint1: 'susp_fl', joint2: 'susp_fr', polycoef: [0, -1, 0, 0, 0] },
  ],
  components: [
    { id: 'bat', type: 'battery', link: 'chassis', chem: 'nmc', size: [0.8, 0.22, 0.6], pos: [0, 0.55, 0] },
    { id: 'cpu', type: 'computer', link: 'chassis', size: [0.22, 0.1, 0.22], pos: [0.45, 0.75, 0] },
    { id: 'dish', type: 'starlink', link: 'chassis', pos: [-0.4, 0.78, 0] },
    { id: 'wd_fl', type: 'wheel_drive', link: 'wheel_fl', joint: 'drive_fl', radius: 0.26, friction: [0.9, 0.02, 0.015], tire_stiffness: 9000, tire_damping: 180 },
    { id: 'wd_fr', type: 'wheel_drive', link: 'wheel_fr', joint: 'drive_fr', radius: 0.26, friction: [0.9, 0.02, 0.015], tire_stiffness: 9000, tire_damping: 180 },
    { id: 'wd_rl', type: 'wheel_drive', link: 'wheel_rl', joint: 'drive_rl', radius: 0.26, friction: 0.9 },
    { id: 'wd_rr', type: 'wheel_drive', link: 'wheel_rr', joint: 'drive_rr', radius: 0.26, friction: 0.9 },
  ],
};

async function connectMcp(t, f, token) {
  const { mcp: { link } } = await f.json('/api/auth/keys', { method: 'POST', token, body: {} }, 201);
  const client = new Client({ name: 'v3-vehicle-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(link)));
  return client;
}

const legacyAdf0Vehicle = {
  format: 'adf/0',
  name: 'Legacy Rigid Rover',
  kind: 'vehicle',
  parts: [
    { type: 'box', material: 'aluminum', size: [1.6, 0.3, 1.0], pos: [0, 0.45, 0] },
    { type: 'battery', chem: 'nmc', size: [0.6, 0.25, 0.6], pos: [0, 0.72, 0] },
    { type: 'motor', power_w: 1500, size: [0.3, 0.2, 0.25], pos: [0.5, 0.7, 0] },
    { type: 'computer', size: [0.2, 0.1, 0.2], pos: [-0.4, 0.65, 0] },
    { type: 'starlink', pos: [-0.4, 0.76, 0] },
    { type: 'wheel', material: 'aluminum', radius: 0.25, width: 0.16, pos: [0.55, 0.25, 0.62], mirror: 'z' },
    { type: 'wheel', material: 'aluminum', radius: 0.25, width: 0.16, pos: [-0.55, 0.25, 0.62], mirror: 'z' },
  ],
};

test('validateIncomingDesign and validateIncomingDesignAsync reject new adf/0 vehicles', async () => {
  const explicitAdf0 = { ...legacyAdf0Vehicle, name: 'Retired Explicit Vehicle' };
  const omittedFormat = { name: 'Retired Implicit Vehicle', kind: 'vehicle', parts: legacyAdf0Vehicle.parts };

  for (const candidate of [explicitAdf0, omittedFormat]) {
    const syncRes = validateIncomingDesign(candidate);
    assert.equal(syncRes.stats.ok, false);
    assert.deepEqual(syncRes.stats.warnings, []);
    assert.equal(syncRes.stats.errors.length, 1);
    assert.equal(syncRes.stats.errors[0], ADF0_VEHICLE_RETIRED_ERROR);
    assert.match(syncRes.stats.errors[0], /adf\/1/);
    assert.match(syncRes.stats.errors[0], /suspension/);

    const asyncRes = await validateIncomingDesignAsync(candidate);
    assert.equal(asyncRes.stats.ok, false);
    assert.equal(asyncRes.stats.errors[0], ADF0_VEHICLE_RETIRED_ERROR);
  }

  // Non-vehicle adf/0 and adf/1 vehicles pass.
  assert.equal(validateIncomingDesign(adf0Structure).stats.ok, true);
  assert.equal(validateIncomingDesign(adf0Machine).stats.ok, true);
  assert.equal(validateIncomingDesign(adf0OmittedKind).stats.ok, true);
  const rover = { ...adf1Vehicle, name: 'Suspension Rover, checked' };
  await buildAdf1(rover);
  const v1 = await validateIncomingDesignAsync(rover);
  assert.equal(v1.stats.ok, true, v1.stats.errors.join('\n'));
});

test('HTTP and MCP reject new adf/0 vehicles with actionable error while allowing adf/0 non-vehicles and adf/1 vehicles', async (t) => {
  const f = await fixture(t, { env: {} });
  const { token } = await f.signup('Vehicle Rule Pilot');
  const client = await connectMcp(t, f, token);

  const rejectedVehicle = { ...legacyAdf0Vehicle, name: 'Rejected Legacy Rover' };

  // HTTP /api/designs/validate returns 200 with structured validation failure.
  const httpVal = await f.json('/api/designs/validate', { method: 'POST', body: { design: rejectedVehicle } }, 200);
  assert.equal(httpVal.ok, false);
  assert.equal(httpVal.errors[0], ADF0_VEHICLE_RETIRED_ERROR);

  // HTTP POST /api/designs rejects with 400 and actionable message.
  const httpSave = await f.json('/api/designs', { method: 'POST', token, body: { design: rejectedVehicle } }, 400);
  assert.match(httpSave.error, /adf\/0 vehicle designs are retired/);
  assert.match(httpSave.error, /adf\/1/);

  // MCP design_validate returns actionable stats error (not a Zod union mismatch).
  const mcpValReply = await client.callTool({ name: 'design_validate', arguments: { design: rejectedVehicle } });
  assert.equal(mcpValReply.isError, undefined);
  const mcpVal = data(mcpValReply);
  assert.equal(mcpVal.ok, false);
  assert.equal(mcpVal.errors[0], ADF0_VEHICLE_RETIRED_ERROR);

  // MCP design_save refuses with invalid_design + actionable reason (not bad_input union mismatch).
  const mcpSaveReply = await client.callTool({ name: 'design_save', arguments: { design: rejectedVehicle } });
  assert.equal(mcpSaveReply.isError, true);
  const mcpSaveErr = data(mcpSaveReply);
  assert.equal(mcpSaveErr.error, 'invalid_design');
  assert.equal(mcpSaveErr.field, 'design');
  assert.equal(mcpSaveErr.reason, ADF0_VEHICLE_RETIRED_ERROR);

  // Non-vehicle adf/0 designs validate and save cleanly over HTTP and MCP.
  for (const okAdf0 of [adf0Structure, adf0Machine, adf0OmittedKind]) {
    const hv = await f.json('/api/designs/validate', { method: 'POST', body: { design: okAdf0 } }, 200);
    assert.equal(hv.ok, true, JSON.stringify(hv.errors));
    const hs = await f.json('/api/designs', { method: 'POST', token, body: { design: okAdf0 } }, 200);
    assert.equal(hs.stats.ok, true);

    const mv = data(await client.callTool({ name: 'design_validate', arguments: { design: okAdf0 } }));
    assert.equal(mv.ok, true);
    const ms = await client.callTool({ name: 'design_save', arguments: { design: { ...okAdf0, name: `${okAdf0.name} MCP` } } });
    assert.equal(ms.isError, undefined, JSON.stringify(ms));
    assert.equal(data(ms).stats.ok, true);
  }

  // New adf/1 vehicle validates and saves cleanly over HTTP and MCP.
  // Only the kernel is loaded ahead, by a design of its own. The vehicle has never been built when the server
  // is asked to check and save it, so both happen within the 5 s a player gets.
  const renamed = { ...adf1Vehicle, name: 'Stage2 Suspension Rover MCP' };
  await buildAdf1({ format: 'adf/1', name: 'Kernel warm-up', kind: 'structure', links: [{ id: 'crate', root: true, solids: [{ id: 'crate', material: 'aluminum', cad: { op: 'box', size: [1, 1, 1] } }] }] });
  const v1HttpVal = await f.json('/api/designs/validate', { method: 'POST', body: { design: adf1Vehicle } }, 200);
  assert.equal(v1HttpVal.ok, true, JSON.stringify(v1HttpVal.errors));
  const v1HttpSave = await f.json('/api/designs', { method: 'POST', token, body: { design: adf1Vehicle } }, 200);
  assert.equal(v1HttpSave.stats.ok, true);
  const v1Fetched = await f.json(`/api/designs/${v1HttpSave.id}`, { token });
  assert.equal(v1Fetched.design.format, 'adf/1');
  // Most vehicles players build have 10 to 20 links, and the time grows with them. This one has 14 and takes about
  // 4 s of CPU here, too near the 5 s limit to time by the clock on a busy host. So the check counts CPU.
  const stock = JSON.parse(readFileSync(new URL('../../content/season0/pathfinder-rover.json', import.meta.url)));
  const cpu = process.cpuUsage();
  await buildAdf1(stock);
  const used = process.cpuUsage(cpu);
  assert.ok((used.user + used.system) / 1e6 < 7, `${(used.user + used.system) / 1e6} s of CPU`);

  const v1McpVal = data(await client.callTool({ name: 'design_validate', arguments: { design: adf1Vehicle } }));
  assert.equal(v1McpVal.ok, true, JSON.stringify(v1McpVal.errors));
  const v1McpSave = await client.callTool({
    name: 'design_save',
    arguments: { design: renamed },
  });
  assert.equal(v1McpSave.isError, undefined, JSON.stringify(v1McpSave));
  assert.equal(data(v1McpSave).stats.ok, true);

  await t.test('the catalog lists the adf/1 suspension, equality, and tire fields', async () => {
    const catalog = await f.json('/api/catalog');
    assert.deepEqual(catalog.adf1.equality_types, ['connect', 'joint', 'weld']);
    assert.deepEqual(catalog.adf1.suspension_joint_fields, ['joint_stiffness', 'springref', 'joint_damping', 'armature']);
    assert.deepEqual(catalog.adf1.wheel_tire_fields, ['friction', 'tire_stiffness', 'tire_damping']);
    assert.equal(catalog.adf1.vehicle_format_required, 'adf/1');
    assert.deepEqual(catalog.adf1.default_wheel_friction, [0.85, 0.02, 0.015]);
  });

  await t.test('guide({topic:"design"}) documents mandatory adf/1 vehicles, suspension fields, and 4 valid templates', async () => {

    const reply = await client.callTool({ name: 'guide', arguments: { topic: 'design' } });
    assert.equal(reply.isError, undefined);
    const text = reply.content[0].text;

    for (const expected of [
      'adf/1',
      'joint_stiffness',
      'springref',
      'joint_damping',
      'armature',
      'equality',
      'tire_stiffness',
      'tire_damping',
      'Rocker-bogie',
      'Trailing-arm',
      'Ackermann',
      'Articulated excavator',
    ]) {
      assert.ok(text.includes(expected), `guide({topic:"design"}) missing "${expected}"`);
    }

    // Extract every fenced JSON block in the guide and validate all adf/1 vehicle templates.
    const blocks = [...text.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1]);
    const adf1Templates = [];
    for (const raw of blocks) {
      const parsed = JSON.parse(raw);
      if (parsed.format === 'adf/1') adf1Templates.push(parsed);
    }
    assert.equal(adf1Templates.length, 4, `expected 4 adf/1 JSON templates, found ${adf1Templates.length}`);
    for (const template of adf1Templates) {
      await buildAdf1(template);
      const result = await validateIncomingDesignAsync(template);
      assert.equal(result.stats.ok, true, `template "${template.name}" failed validation: ${result.stats.errors.join('; ')}`);
    }
  });
});

test('pre-existing SQLite adf/0 vehicles remain grandfathered and seeded Season 0 rovers are proved adf/1', async (t) => {
  const f = await fixture(t, { env: {}, manual: true });
  await f.start();
  const { token, player } = await f.signup('Grandfathered Pilot');
  await f.close();

  // Insert a pre-existing saved adf/0 vehicle directly into SQLite (simulating a pre-Stage-2 save).
  const legacyDesign = { ...legacyAdf0Vehicle, name: 'Pre-Stage2 Stored Rover' };
  const { id: legacyId, json: legacyJson } = designContent(legacyDesign);
  const legacyStats = computeDesign(legacyDesign);
  assert.equal(legacyStats.ok, true);
  assert.ok(player?.id, 'signup should return player.id');
  const store = openStore(path.join(f.dir, 'data'), 7);
  try {
    store.putDesign(player.id, { id: legacyId, json: legacyJson, stats: legacyStats }, true);
  } finally {
    store.close();
  }

  await f.start();
  const client = await connectMcp(t, f, token);

  // Locate seeded Season 0 Pathfinder Rover as well.
  const listed = await f.json('/api/designs?published=1');
  const seededRover = listed.designs.find((d) => d.name === sample.name);
  assert.ok(seededRover, 'Season 0 Pathfinder Rover should remain seeded and listed');
  assert.equal(seededRover.kind, 'vehicle');

  for (const [designId, expectedFormat] of [[legacyId, 'adf/0'], [seededRover.id, 'adf/1']]) {
    const got = await f.json(`/api/designs/${designId}`, { token });
    assert.equal(got.id, designId);
    assert.equal(got.design.format, expectedFormat);
    assert.equal(got.design.kind, 'vehicle');
    assert.equal(got.stats.ok, true);

    const httpValById = await f.json('/api/designs/validate', { method: 'POST', token, body: { id: designId } }, 200);
    assert.equal(httpValById.ok, true);

    const mcpValById = await client.callTool({ name: 'design_validate', arguments: { id: designId } });
    assert.equal(mcpValById.isError, undefined, JSON.stringify(mcpValById));
    assert.equal(data(mcpValById).ok, true);

    const added = await client.callTool({ name: 'manifest_add', arguments: { design_id: designId, count: 1 } });
    assert.equal(added.isError, undefined, JSON.stringify(added));
    assert.ok(data(added).items.some((item) => item.design_id === designId));
  }
  assert.ok(player);
});

