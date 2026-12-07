import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  DEG_TO_RAD,
  actuatedJoints,
  jointToSI,
} from '../v3/contract.js';
import { VOXEL_MAT, CHUNK_VOLUME, encodeChunkRLE, rleToBase64, localIndex } from '../voxels.js';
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
    cachedEval = await evaluateAdf1WithCad(makeSixLinkRoverAdf1());
    assert.equal(cachedEval.ok, true, cachedEval.errors?.join('; '));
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
    const reads = makeReadBudget();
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
