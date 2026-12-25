import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  DEG_TO_RAD,
  actuatedJoints,
  jointToSI,
  validateAdf1Structure,
} from '../v3/contract.js';
import { VOXEL_MAT, CHUNK_VOLUME, encodeChunkRLE, rleToBase64, localIndex, createVoxelWorld } from '../voxels.js';
import { evaluateAdf1WithCad } from '../cad/evaluate.js';
import { closeCadPool } from '../cad/pool.js';
import { makeSixLinkRoverAdf1 } from '../cad/rover-fixture.js';
import {
  exportAdf1ToMjcf,
  exportAdf1ToUsda,
  exportAdf1ToUsdz,
  exportAdf1ToUrdf,
  exportAdf1ToGlb,
  sampleTerrainPatch,
  extractVoxelBoxesFromChunks,
  exportTerrainPatchToUsda,
  exportTerrainPatchToUsdz,
  exportTerrainPatchToMjcf,
} from './index.js';
import { buildDesignObject, disposeDesignObject } from '../../client/src/design/buildMesh.js';
import * as orch1Export from '../../server/v3/orch1-export.js';
import { makeReadBudget } from '../../server/read-budget.js';
import { sendError } from '../../server/api.js';

/**
 * Parse a ZIP archive and verify every local file header's payload starts on a 64-byte boundary.
 */
function inspectUsdzZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const entries = [];
  let off = 0;

  while (off + 30 <= bytes.length && view.getUint32(off, true) === 0x04034b50) {
    const method = view.getUint16(off + 8, true);
    const compSize = view.getUint32(off + 18, true);
    const uncompSize = view.getUint32(off + 22, true);
    const nameLen = view.getUint16(off + 26, true);
    const extraLen = view.getUint16(off + 28, true);
    const name = decoder.decode(bytes.subarray(off + 30, off + 30 + nameLen));
    const dataOffset = off + 30 + nameLen + extraLen;
    const data = bytes.subarray(dataOffset, dataOffset + compSize);
    entries.push({ name, method, compSize, uncompSize, dataOffset, data });
    off = dataOffset + compSize;
  }

  // Verify central directory + EOCD signatures exist after local entries
  const hasCentralDir = off + 4 <= bytes.length && view.getUint32(off, true) === 0x02014b50;
  const eocdSig = view.getUint32(bytes.length - 22, true);
  return { entries, hasCentralDir, hasEocd: eocdSig === 0x06054b50 };
}

let cachedEval = null;
async function getEvaluatedRover() {
  if (!cachedEval) {
    // (The kernel's cold start counts against the 5 s default.)
    const evaluated = await evaluateAdf1WithCad(makeSixLinkRoverAdf1(), { timeoutMs: 120000 });
    assert.equal(evaluated.ok, true, evaluated.errors?.join('; '));
    cachedEval = evaluated;
  }
  return cachedEval;
}

after(async () => {
  await orch1Export.close();
  await closeCadPool();
});

describe('Orch 1: Pure-JS Robotics & Isaac Sim Exporters (MJCF, USDA/USDZ, URDF, GLB, Terrain)', () => {
  it('emits valid MuJoCo 4.1 MJCF XML with radian compiler, implicitfast, Mars gravity, and canonical actuator ordering', async () => {
    const ev = await getEvaluatedRover();
    const xml = exportAdf1ToMjcf(ev.resolved, ev.stats, { linkMeshes: ev.link_meshes });

    assert.ok(xml.includes('<compiler angle="radian"'));
    assert.ok(xml.includes('integrator="implicitfast"'));
    assert.ok(xml.includes('timestep="0.004"'));
    assert.ok(xml.includes('gravity="0 0 -3.721"'));
    assert.ok(xml.includes('<freejoint name="chassis_free"/>'));

    // Every link body and exact inertial must be emitted
    for (const link of ev.resolved.links) {
      assert.ok(xml.includes(`<body name="${link.id}"`), `missing body ${link.id}`);
    }
    assert.ok(xml.includes('diaginertia='));

    // Verify <actuator> emission order strictly matches actuatedJoints(design)
    const expectedJointOrder = actuatedJoints(ev.resolved).map((j) => j.id);
    const actBlock = xml.match(/<actuator>([\s\S]*?)<\/actuator>/)?.[1] ?? '';
    const emittedJointOrder = [...actBlock.matchAll(/joint="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(emittedJointOrder, expectedJointOrder);
    assert.equal(emittedJointOrder.length, 5);
  });

  it('emits OpenUSD .usda and 64-byte-aligned uncompressed .usdz with UsdPhysics, ArticulationRootAPI, and DriveAPI', async () => {
    const ev = await getEvaluatedRover();
    const usda = exportAdf1ToUsda(ev.resolved, ev.stats, { linkMeshes: ev.link_meshes });

    assert.ok(usda.startsWith('#usda 1.0'));
    assert.ok(usda.includes('upAxis = "Z"'));
    assert.ok(usda.includes('metersPerUnit = 1.0'));
    assert.ok(usda.includes('def PhysicsScene "PhysicsScene"'));
    assert.ok(usda.includes('float physics:gravityMagnitude = 3.721'));
    assert.ok(usda.includes('PhysicsArticulationRootAPI'));
    assert.ok(usda.includes('PhysicsRigidBodyAPI'));
    assert.ok(usda.includes('PhysicsMassAPI'));
    assert.ok(usda.includes('PhysicsCollisionAPI'));
    assert.ok(usda.includes('PhysicsMeshCollisionAPI'));
    assert.ok(usda.includes('physics:approximation = "convexHull"'));
    assert.ok(usda.includes('def PhysicsRevoluteJoint "j_arm_pitch"'));

    // Verify revolute joint limits are emitted in degrees and DriveAPI gains scaled by PI/180
    const armJoint = ev.resolved.joints.find((j) => j.id === 'j_arm_pitch');
    const armSI = jointToSI(armJoint);
    assert.ok(usda.includes('float physics:lowerLimit = -45'));
    assert.ok(usda.includes('float physics:upperLimit = 135'));
    const expectedStiff = Number((armSI.usd_drive.stiffness_usd).toFixed(6)).toString();
    const expectedDamp = Number((armSI.usd_drive.damping_usd).toFixed(6)).toString();
    assert.ok(usda.includes(`float drive:angular:physics:stiffness = ${expectedStiff}`), `missing stiffness ${expectedStiff}`);
    assert.ok(usda.includes(`float drive:angular:physics:damping = ${expectedDamp}`), `missing damping ${expectedDamp}`);
    assert.ok(Math.abs(armSI.usd_drive.stiffness_usd - 4500 * DEG_TO_RAD) < 1e-12);

    // Verify 64-byte-aligned uncompressed USDZ archive
    const usdz = exportAdf1ToUsdz(ev.resolved, ev.stats, { linkMeshes: ev.link_meshes });
    const parsed = inspectUsdzZip(usdz);
    assert.equal(parsed.hasCentralDir, true);
    assert.equal(parsed.hasEocd, true);
    assert.equal(parsed.entries.length, 1);
    const entry = parsed.entries[0];
    assert.equal(entry.method, 0, 'USDZ entries must use STORE (uncompressed)');
    assert.equal(entry.dataOffset % 64, 0, `USDZ payload offset ${entry.dataOffset} must be 64-byte aligned`);
    assert.ok(entry.name.endsWith('.usda'));
    assert.equal(new TextDecoder().decode(entry.data), usda);
  });

  it('emits valid ROS2/Isaac URDF XML with Z-up exact 3x3 inertials and radian limits', async () => {
    const ev = await getEvaluatedRover();
    const urdf = exportAdf1ToUrdf(ev.resolved, ev.stats);

    assert.ok(urdf.startsWith('<?xml version="1.0"?>'));
    assert.ok(urdf.includes('<robot name="Ares 6-Link Rover">'));
    for (const link of ev.resolved.links) {
      assert.ok(urdf.includes(`<link name="${link.id}">`));
    }
    for (const joint of ev.resolved.joints) {
      assert.ok(urdf.includes(`<joint name="${joint.id}" type="${joint.type}">`));
    }
    assert.ok(urdf.includes('<inertia ixx='));
    // Arm pitch limits [-45, 135] deg -> [-0.785398, 2.356194] rad
    assert.ok(urdf.includes('lower="-0.785398" upper="2.356194"'));
  });

  it('emits valid binary glTF 2.0 (.glb) with magic header, 6 link nodes, and BIN geometry', async () => {
    const ev = await getEvaluatedRover();
    const glb = exportAdf1ToGlb(ev.resolved, ev.stats, { linkMeshes: ev.link_meshes });

    assert.ok(glb instanceof Uint8Array && glb.byteLength > 1000);
    const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
    assert.equal(view.getUint32(0, true), 0x46546c67, 'GLB magic must be "glTF"');
    assert.equal(view.getUint32(4, true), 2, 'GLB version must be 2');
    assert.equal(view.getUint32(8, true), glb.byteLength);

    const jsonLen = view.getUint32(12, true);
    assert.equal(view.getUint32(16, true), 0x4e4f534a, 'Chunk 0 must be JSON');
    const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen)));
    assert.equal(gltf.asset.version, '2.0');
    assert.equal(gltf.meshes.length, 6);
    assert.ok(gltf.nodes.some((n) => n.name === 'chassis'));
    assert.ok(gltf.nodes.some((n) => n.name === 'scoop_bucket'));
    assert.equal(view.getUint32(20 + jsonLen + 4, true), 0x004e4942, 'Chunk 1 must be BIN');
  });

  it('exports Mars site terrain + site_voxels patches as .usda, 64B-aligned .usdz, and .mjcf', () => {
    // Build a synthetic voxel chunk with a 3-voxel rock wall near (0, 0)
    const rawChunk = new Uint8Array(CHUNK_VOLUME);
    rawChunk[localIndex(2, 1, 2)] = VOXEL_MAT.ROCK;
    rawChunk[localIndex(3, 1, 2)] = VOXEL_MAT.ROCK;
    rawChunk[localIndex(4, 1, 2)] = VOXEL_MAT.ROCK;
    const chunks = [{ cx: 0, cy: 0, cz: 0, rle: rleToBase64(encodeChunkRLE(rawChunk)) }];
    const voxelBoxes = extractVoxelBoxesFromChunks(chunks, [2, 2], 12);
    assert.equal(voxelBoxes.length, 1, 'contiguous X-run of 3 rock voxels merges into 1 compact box');
    assert.equal(voxelBoxes[0].size[0], 1.5);
    assert.deepEqual(voxelBoxes[0].pos, [1.75, 0.75, 1.25], 'legacy v1 chunk keeps its 0.5 m voxels in an 8 m chunk');

    // A smooth v2 chunk: placed solid samples become 0.25 m boxes; virgin ground is the heightfield's.
    const world = createVoxelWorld(() => 0);
    world.placeRegion({ shape: 'voxels', list: [[4, 2, 4, 'concrete'], [5, 2, 4, 'concrete'], [6, 2, 4, 'concrete']] });
    const v2Chunks = world.chunkEntries().map((c) => ({ cx: c.cx, cy: c.cy, cz: c.cz, rle: world.exportChunk(c.cx, c.cy, c.cz).b64 }));
    const v2Boxes = extractVoxelBoxesFromChunks(v2Chunks, [1, 1], 12);
    assert.equal(v2Boxes.length, 1, 'three placed samples in a row merge into one box');
    assert.deepEqual(v2Boxes[0].size, [0.75, 0.25, 0.25]);
    assert.deepEqual(v2Boxes[0].pos, [1.25, 0.5, 1]);
    assert.equal(v2Boxes[0].material, 'concrete');
    assert.deepEqual(extractVoxelBoxesFromChunks(world.chunkEntries(), [1, 1], 12), v2Boxes, 'raw chunks give the same boxes');

    const patch = sampleTerrainPatch({
      site: 'jezero',
      center: [2, 2],
      radius_m: 6,
      spacing_m: 1,
      heightAt: (x, z) => -0.02 * ((x - 2) ** 2 + (z - 2) ** 2),
      voxels: voxelBoxes,
    });
    assert.equal(patch.count, 13);

    const usda = exportTerrainPatchToUsda(patch);
    assert.ok(usda.startsWith('#usda 1.0'));
    assert.ok(usda.includes('def Mesh "TerrainPatch"'));
    assert.ok(usda.includes('def Cube "Voxel_0"'));

    const usdz = exportTerrainPatchToUsdz(patch);
    const zipInfo = inspectUsdzZip(usdz);
    assert.equal(zipInfo.entries[0].dataOffset % 64, 0);

    const mjcf = exportTerrainPatchToMjcf(patch);
    assert.ok(mjcf.includes('<hfield name="terrain_hf" nrow="13" ncol="13"'));
    assert.ok(mjcf.includes('<geom name="voxel_0" type="box"'));
  });

  it('builds articulated adf/1 client meshes with links map while preserving adf/0 behavior', async () => {
    const ev = await getEvaluatedRover();
    const rover = makeSixLinkRoverAdf1();

    // 1. adf/1 with raw fallback primitives (deployed vs stowed)
    const dep = buildDesignObject(rover, { state: 'deployed' });
    const sto = buildDesignObject(rover, { state: 'stowed' });
    assert.ok(dep.group);
    assert.equal(Object.keys(dep.links).length, 6);
    assert.ok(dep.links.chassis);
    assert.ok(dep.links.scoop_bucket);
    assert.ok(
      sto.links.scoop_bucket.position.x < dep.links.scoop_bucket.position.x - 0.5,
      'stowed scoop_bucket link origin must move inward via FK at stowed_q',
    );
    disposeDesignObject(dep.group);
    disposeDesignObject(sto.group);

    // 2. adf/1 with evaluated B-Rep tessellated link meshes
    const tess = buildDesignObject(rover, { linkMeshes: ev.link_meshes });
    assert.equal(Object.keys(tess.links).length, 6);
    assert.ok(tess.box.max.x > tess.box.min.x);
    disposeDesignObject(tess.group);

    // 3. adf/0 backward compatibility regression check
    const adf0 = {
      format: 'adf/0',
      name: 'Legacy Buggy',
      kind: 'vehicle',
      parts: [
        { type: 'box', material: 'aluminum', size: [1.5, 0.2, 1.0], pos: [0, 0.4, 0] },
        { type: 'wheel', material: 'aluminum', radius: 0.3, width: 0.2, pos: [0.6, 0.3, 0.6], mirror: 'xz' },
      ],
    };
    const legacy = buildDesignObject(adf0);
    assert.equal(Array.isArray(legacy.links), true);
    assert.equal(legacy.wheels.length, 4);
    disposeDesignObject(legacy.group);
  });

  it('serves HTTP routes and MCP tools from server/v3/orch1-export.js with content-hash caching', async () => {
    const rover = makeSixLinkRoverAdf1();
    const designId = 'abcdef012345';

    const app = express();
    const reads = makeReadBudget({ clock: () => 0 });   // a busy host must not spend the budget
    const mockGame = {
      get(id, _caller, run) {
        assert.equal(id, designId);
        return run(() => ({ id, published: true, design: rover }));
      },
    };
    const mockStage = {
      enabled: true,
      scan(_site, pos, count, spacing) {
        const origin = [pos[0] - ((count - 1) * spacing) / 2, pos[1] - ((count - 1) * spacing) / 2];
        const cells = Array.from({ length: count * count }, () => [0.25, 'regolith']);
        return { origin, count, spacing_m: spacing, cells };
      },
      voxelsText() {
        return JSON.stringify({ chunks: [] });
      },
    };

    orch1Export.mountRoutes(app, {
      stage: mockStage,
      game: mockGame,
      reads,
      optional: (_req, _res, next) => next(),
      visitor: (_req, _res, next) => next(),
      player: () => null,
      limit: () => (_req, _res, next) => next(),
      parseDesign: express.json({ limit: '512kb' }),
      env: {},
    });
    app.use(sendError);

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. POST /api/v3/designs/evaluate
      const evalRes = await fetch(`${base}/api/v3/designs/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ design: rover }),
      });
      assert.equal(evalRes.status, 200);
      const evalJson = await evalRes.json();
      assert.equal(evalJson.ok, true);
      assert.equal(evalJson.stats.v3.links_physics.length, 6);

      // 2. GET /api/designs/:id/export/:fmt for all 6 formats
      for (const fmt of ['step', 'usda', 'usdz', 'mjcf', 'urdf', 'glb']) {
        const res = await fetch(`${base}/api/designs/${designId}/export/${fmt}`);
        assert.equal(res.status, 200, `export ${fmt} failed with ${res.status}`);
        const buf = new Uint8Array(await res.arrayBuffer());
        assert.ok(buf.byteLength > 100, `export ${fmt} returned tiny payload`);
        assert.ok(res.headers.get('x-content-hash'));
        if (fmt === 'step') assert.ok(new TextDecoder().decode(buf).startsWith('ISO-10303-21;'));
        if (fmt === 'usdz') assert.equal(inspectUsdzZip(buf).entries[0].dataOffset % 64, 0);
        if (fmt === 'glb') assert.equal(new DataView(buf.buffer).getUint32(0, true), 0x46546c67);
      }

      // 3. GET /api/sites/:site/terrain-export
      const terrRes = await fetch(`${base}/api/sites/jezero/terrain-export?x=0&z=0&radius_m=4&spacing_m=1&format=mjcf`);
      assert.equal(terrRes.status, 200);
      const terrXml = await terrRes.text();
      assert.ok(terrXml.includes('<hfield name="terrain_hf"'));

      // 4. Verify MCP tools registration & execution
      const registeredTools = new Map();
      orch1Export.registerMcpTools({
        tool: (name, _desc, _schema, fn) => registeredTools.set(name, fn),
        arg: (schema) => schema,
        stage: mockStage,
        game: mockGame,
        reads,
        req: { ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } },
        player: null,
      });
      assert.ok(registeredTools.has('design_evaluate_v3'));
      assert.ok(registeredTools.has('design_export'));
      assert.ok(registeredTools.has('terrain_export'));

      const mcpEval = await registeredTools.get('design_evaluate_v3')({ design: rover });
      const mcpEvalPayload = JSON.parse(mcpEval.content[0].text);
      assert.equal(mcpEvalPayload.ok, true);

      const mcpExport = await registeredTools.get('design_export')({ format: 'mjcf', id: designId });
      const mcpExportPayload = JSON.parse(mcpExport.content[0].text);
      assert.equal(mcpExportPayload.encoding, 'utf8');
      assert.ok(mcpExportPayload.content.includes('<compiler angle="radian"'));

      const mcpTerrain = await registeredTools.get('terrain_export')({ site: 'jezero', x: 0, z: 0, radius_m: 4, spacing_m: 1, format: 'usda' });
      const mcpTerrainPayload = JSON.parse(mcpTerrain.content[0].text);
      assert.ok(mcpTerrainPayload.content.includes('def Mesh "TerrainPatch"'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

const WORKER_PY = '/srv/workspaces/personal/scratch/adf-v3-worker-venv/bin/python';

// Run a short Python snippet in the MuJoCo 4.1 worker venv with `text` on stdin.
function runWorkerPy(code, text) {
  const r = spawnSync(WORKER_PY, ['-I', '-c', code], { input: text, encoding: 'utf8', timeout: 60000 });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

/** The evaluated 6-link rover with Stage 2 suspension fields, couplings and tyres added. */
async function getSuspendedRover() {
  const ev = await getEvaluatedRover();
  const resolved = structuredClone(ev.resolved);
  resolved.links.push({ id: 'shock', solids: [{ material: 'aluminum', cad: { op: 'box', size: [0.1, 0.3, 0.1] } }] });
  const arm = resolved.joints.find((j) => j.id === 'j_arm_pitch');
  Object.assign(arm, { joint_stiffness: 1200, springref: 30, armature: 0.08 });
  resolved.joints.push({
    id: 'j_shock', type: 'prismatic', parent: 'chassis', child: 'shock', parent_pos: [-0.6, -0.1, 0],
    axis: [0, 1, 0], limits: [-0.1, 0.05], joint_stiffness: 9000, springref: 0.02, joint_damping: 300,
  });
  resolved.equality = [
    { type: 'joint', joint1: 'j_scoop_curl', joint2: 'j_arm_pitch', polycoef: [0.1, -0.5, 0, 0, 0] },
    { type: 'connect', body1: 'chassis', body2: 'scoop_bucket', anchor: [1.2, 0.3, 0.1], solref: [0.01, 1] },
    { type: 'weld', body1: 'arm_boom', body2: 'scoop_bucket', relpose: [1.1, 0.2, 0.3, Math.SQRT1_2, 0, Math.SQRT1_2, 0], solimp: [0.9, 0.95, 0.001] },
    { type: 'joint', joint1: 'j_wheel_fr', joint2: 'j_wheel_fl', polycoef: [0, 1, 0.2, 0, 0] },
  ];
  const wfl = resolved.components.find((c) => c.type === 'wheel_drive' && c.link === 'wheel_fl');
  Object.assign(wfl, { friction: 0.9, tire_stiffness: 12000, tire_damping: 150 });
  resolved.components.push(
    { type: 'wheel_drive', link: 'wheel_fr', joint: 'j_wheel_fr', radius: 0.35, width: 0.24 },
    { type: 'wheel_drive', link: 'wheel_rl', joint: 'j_wheel_rl', radius: 0.35, width: 0.24, friction: [1.1, 0.03, 0.01], tire_stiffness: 200000 },
  );
  const check = validateAdf1Structure(resolved);
  assert.equal(check.ok, true, check.errors.join('; '));
  assert.equal(check.warnings.length, 1, 'wheel_rl tyre must be capped');
  return { ev, resolved };
}

describe('Stage 2: adf/1 suspension, equality and tyre export (MJCF, URDF, USD)', () => {
  it('emits passive joint springs, equality constraints and tyre contact in MJCF that MuJoCo 4.1 compiles', async () => {
    const { ev, resolved } = await getSuspendedRover();
    const xml = exportAdf1ToMjcf(resolved, ev.stats, { linkMeshes: ev.link_meshes });
    assert.equal(xml, exportAdf1ToMjcf(resolved, ev.stats, { linkMeshes: ev.link_meshes }), 'MJCF must be deterministic');

    const armLine = xml.split('\n').find((l) => l.includes('<joint name="j_arm_pitch"'));
    assert.match(armLine, / damping="2\.5" stiffness="1200" springref="0\.523599" armature="0\.08"\/>$/);
    const shockLine = xml.split('\n').find((l) => l.includes('<joint name="j_shock"'));
    assert.match(shockLine, /type="slide"/);
    assert.match(shockLine, / damping="300" stiffness="9000" springref="0\.02"\/>$/);
    const scoopLine = xml.split('\n').find((l) => l.includes('<joint name="j_scoop_curl"'));
    assert.match(scoopLine, / damping="1"\/>$/);
    assert.ok(!scoopLine.includes('stiffness='));

    const eqBlock = xml.match(/<equality>\n([\s\S]*?)\n {2}<\/equality>/)?.[1];
    assert.ok(eqBlock, 'missing <equality> block');
    assert.deepEqual(eqBlock.split('\n').map((l) => l.trim()), [
      '<joint name="eq_0_joint" joint1="j_scoop_curl" joint2="j_arm_pitch" polycoef="0.1 -0.5 0 0 0"/>',
      '<connect name="eq_1_connect" body1="chassis" body2="scoop_bucket" anchor="1.2 -0.1 0.3" solref="0.01 1"/>',
      '<weld name="eq_2_weld" body1="arm_boom" body2="scoop_bucket" relpose="1.1 -0.3 0.2 0.707107 0 0 0.707107" solimp="0.9 0.95 0.001"/>',
      '<joint name="eq_3_joint" joint1="j_wheel_fr" joint2="j_wheel_fl" polycoef="0 1 0.2 0 0"/>',
    ]);

    const geomsOf = (link) => xml.split('\n').filter((l) => l.includes('class="collision"') && l.includes(`name="${link}_col_`));
    assert.ok(geomsOf('wheel_fl').length > 0);
    for (const g of geomsOf('wheel_fl')) assert.match(g, / friction="0\.9 0\.02 0\.015" solref="-12000 -150" solimp="0\.9 0\.95 0\.001 0\.5 2"\/>$/);
    for (const g of geomsOf('wheel_fr')) assert.match(g, / friction="0\.85 0\.02 0\.015"\/>$/);
    for (const g of geomsOf('wheel_rl')) assert.match(g, / friction="1\.1 0\.03 0\.01" solref="-17000 -260" solimp="0\.9 0\.95 0\.001 0\.5 2"\/>$/);
    for (const g of geomsOf('chassis')) assert.ok(!g.includes('solref='));

    // No equality block (and unchanged joints) when the design has none
    const plain = exportAdf1ToMjcf(ev.resolved, ev.stats, { linkMeshes: ev.link_meshes });
    assert.ok(!plain.includes('<equality>'));

    if (existsSync(WORKER_PY)) {
      const r = runWorkerPy(
        'import sys, json, mujoco\n'
        + 'm = mujoco.MjModel.from_xml_string(sys.stdin.read())\n'
        + 'jid = lambda n: mujoco.mj_name2id(m, mujoco.mjtObj.mjOBJ_JOINT, n)\n'
        + 'j, s = jid("j_arm_pitch"), jid("j_shock")\n'
        + 'g = mujoco.mj_name2id(m, mujoco.mjtObj.mjOBJ_GEOM, "wheel_fl_col_0")\n'
        + 'd = mujoco.MjData(m)\nmujoco.mj_step(m, d)\n'
        + 'print(json.dumps({"neq": int(m.neq), "eq_type": [int(t) for t in m.eq_type],'
        + ' "k": float(m.jnt_stiffness[j]), "ref": round(float(m.qpos_spring[m.jnt_qposadr[j]]), 6),'
        + ' "arm": round(float(m.dof_armature[m.jnt_dofadr[j]]), 6), "k_shock": float(m.jnt_stiffness[s]),'
        + ' "ref_shock": round(float(m.qpos_spring[m.jnt_qposadr[s]]), 6),'
        + ' "solref": [float(v) for v in m.geom_solref[g]], "friction": [round(float(v), 6) for v in m.geom_friction[g]]}))\n',
        xml,
      );
      assert.equal(r.ok, true, r.err);
      // mjEQ_CONNECT = 0, mjEQ_WELD = 1, mjEQ_JOINT = 2
      assert.deepEqual(JSON.parse(r.out), {
        neq: 4, eq_type: [2, 0, 1, 2], k: 1200, ref: 0.523599, arm: 0.08, k_shock: 9000, ref_shock: 0.02,
        solref: [-12000, -150], friction: [0.9, 0.02, 0.015],
      });
    }
  });

  it('emits URDF dynamics, mimic couplings, gazebo spring/tyre blocks and equality comments as valid XML', async () => {
    const { ev, resolved } = await getSuspendedRover();
    const urdf = exportAdf1ToUrdf(resolved, ev.stats);
    assert.equal(urdf, exportAdf1ToUrdf(resolved, ev.stats));
    assert.ok(urdf.includes('<dynamics damping="2.5" friction="0" stiffness="1200"/>'));
    assert.ok(urdf.includes('<dynamics damping="300" friction="0" stiffness="9000"/>'));
    assert.ok(urdf.includes('<dynamics damping="1" friction="0"/>'));
    // Linear coupling -> standard mimic on joint1; the quadratic one stays a comment only.
    assert.ok(urdf.includes('<mimic joint="j_arm_pitch" multiplier="-0.5" offset="0.1"/>'));
    assert.equal((urdf.match(/<mimic /g) || []).length, 1);
    assert.ok(urdf.includes('<gazebo reference="j_arm_pitch">\n    <springStiffness>1200</springStiffness>\n    <springReference>0.523599</springReference>\n    <!-- adf:armature 0.08 -->\n  </gazebo>'));
    assert.ok(urdf.includes('<gazebo reference="j_shock">\n    <springStiffness>9000</springStiffness>\n    <springReference>0.02</springReference>\n  </gazebo>'));
    assert.ok(urdf.includes('<gazebo reference="wheel_fl">\n    <mu1>0.9</mu1>\n    <mu2>0.9</mu2>\n    <!-- adf:friction 0.9 0.02 0.015 -->\n    <kp>12000</kp>\n    <kd>150</kd>\n  </gazebo>'));
    assert.ok(urdf.includes('<gazebo reference="wheel_fr">\n    <mu1>0.85</mu1>\n    <mu2>0.85</mu2>\n    <!-- adf:friction 0.85 0.02 0.015 -->\n  </gazebo>'));
    assert.ok(urdf.includes('<!-- adf:equality index="1" type="connect" body1="chassis" body2="scoop_bucket" anchor_zup="1.2 -0.1 0.3" solref="0.01 1" -->'));
    assert.ok(urdf.includes('<!-- adf:equality index="2" type="weld" body1="arm_boom" body2="scoop_bucket" relpose_zup="1.1 -0.3 0.2 0.707107 0 0 0.707107" solimp="0.9 0.95 0.001" -->'));
    assert.ok(urdf.includes('<!-- adf:equality index="3" type="joint" joint1="j_wheel_fr" joint2="j_wheel_fl" polycoef="0 1 0.2 0 0" -->'));
    for (const c of urdf.match(/<!--([\s\S]*?)-->/g)) assert.ok(!c.slice(4, -3).includes('--'), `bad comment ${c}`);

    if (existsSync(WORKER_PY)) {
      const r = runWorkerPy(
        'import sys, xml.etree.ElementTree as ET\nr = ET.fromstring(sys.stdin.read())\n'
        + 'print(r.tag, len(r.findall("joint")), len(r.findall("gazebo")), r.find("joint[@name=\'j_scoop_curl\']/mimic").get("joint"))\n',
        urdf,
      );
      assert.equal(r.ok, true, r.err);
      assert.equal(r.out, 'robot 6 5 j_arm_pitch');
    }
  });

  it('emits USD suspension, equality and tyre metadata', async () => {
    const { ev, resolved } = await getSuspendedRover();
    const usda = exportAdf1ToUsda(resolved, ev.stats, { linkMeshes: ev.link_meshes });
    assert.equal(usda, exportAdf1ToUsda(resolved, ev.stats, { linkMeshes: ev.link_meshes }));
    const jointPrim = (name) => usda.match(new RegExp(`def Physics\\w+Joint "${name}"[\\s\\S]*?\\n {8}\\}`))?.[0] ?? '';
    const arm = jointPrim('j_arm_pitch');
    assert.ok(arm.includes('custom float adf:jointStiffness = 1200'));
    assert.ok(arm.includes('custom float adf:springref = 30'));
    assert.ok(arm.includes('custom float adf:jointDamping = 2.5'));
    assert.ok(arm.includes('custom float adf:armature = 0.08'));
    const shock = jointPrim('j_shock');
    assert.ok(shock.includes('def PhysicsPrismaticJoint "j_shock"'));
    assert.ok(shock.includes('custom float adf:jointStiffness = 9000'));
    assert.ok(shock.includes('custom float adf:springref = 0.02'));
    assert.ok(!jointPrim('j_wheel_fl').includes('adf:jointStiffness'));

    assert.ok(usda.includes('custom float3 adf:friction = (0.9, 0.02, 0.015)\n        custom float adf:tireStiffness = 12000\n        custom float adf:tireDamping = 150'));
    assert.ok(usda.includes('custom float3 adf:friction = (0.85, 0.02, 0.015)'));
    assert.ok(usda.includes('custom float3 adf:friction = (1.1, 0.03, 0.01)\n        custom float adf:tireStiffness = 200000\n        custom float adf:tireDamping = 894.427191'));

    assert.ok(usda.includes('def Scope "Equalities"'));
    assert.ok(usda.includes('custom token[] adf:equalities = ["joint", "connect", "weld", "joint"]'));
    const root = 'Ares_6_Link_Rover';
    assert.ok(usda.includes(`def Scope "Eq_0"\n        {\n            custom token adf:type = "joint"\n            custom rel adf:joint1 = </${root}/Joints/j_scoop_curl>\n            custom rel adf:joint2 = </${root}/Joints/j_arm_pitch>\n            custom float[] adf:polycoef = [0.1, -0.5, 0, 0, 0]`));
    assert.ok(usda.includes(`custom rel adf:body1 = </${root}/chassis>\n            custom rel adf:body2 = </${root}/scoop_bucket>\n            custom point3f adf:anchor = (1.2, -0.1, 0.3)\n            custom float[] adf:solref = [0.01, 1]`));
    assert.ok(usda.includes('custom point3f adf:relposePos = (1.1, -0.3, 0.2)\n            custom quatf adf:relposeRot = (0.707107, 0, 0, 0.707107)\n            custom float[] adf:solimp = [0.9, 0.95, 0.001]'));

    const plain = exportAdf1ToUsda(ev.resolved, ev.stats, { linkMeshes: ev.link_meshes });
    assert.ok(!plain.includes('def Scope "Equalities"'));
  });
});
