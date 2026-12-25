// Node `worker_threads` CAD worker running `replicad` + OCCT 8.0 WASM + `hullyeah-3d`.
// Evaluates resolved `adf/1` designs into exact B-Rep physics (`links_physics[]`),
// tessellated visual meshes, tiered convex collision hulls, deployed/stowed bboxes,
// and lossless ISO 10303-21 `.step` assembly bytes with strict `.delete()` hygiene.

import { isMainThread, parentPort } from 'node:worker_threads';
import { deserialize, getHeapStatistics, serialize } from 'node:v8';
import * as replicad from 'replicad';
import {
  MATERIALS,
  FLUIDS,
  BATTERY_CHEM,
  SOLAR_TECH,
  MOTOR,
  FABRICATOR,
  ISRU_APPARATUS,
} from '../materials.js';
import { ECON } from '../constants.js';
import { reactorGeometry, eulerToMatrix } from '../design.js';
import { actuatorMassKg, actuatedJoints } from '../v3/contract.js';
import {
  initCadKernel,
  buildCadShape,
  disposeCadObject,
  tessellateShape,
  shapeBoundingBox,
  exportAssemblySTEP,
} from './kernel.js';
import {
  extractShapeInertia,
  combineInertias,
  boxInertia3x3,
  sphereInertia3x3,
  rotateInertia3x3,
} from './inertia.js';
import { buildLinkColliders } from './collision.js';
import { GeometryCache, contentKey } from './geometry-cache.js';
import {
  computeForwardKinematics,
  expandWorldBBox,
  finalizeBBox,
  mat3Vec,
} from './kinematics.js';

/**
 * This thread's own memory: its JavaScript heap, plus everything V8 holds outside the heap for
 * it, which already includes the WASM memory of both kernels. Not `process.memoryUsage().rss`:
 * that is the whole server's, so a server past the pool's limit lost a worker, with its loaded
 * kernel, after every single job.
 */
function ownMemoryBytes() {
  const { total_heap_size, external_memory } = getHeapStatistics();
  return total_heap_size + external_memory;
}

function flatToRows3x3(m) {
  return [
    [m[0], m[1], m[2]],
    [m[3], m[4], m[5]],
    [m[6], m[7], m[8]],
  ];
}

function transformShapeForStep(oc, shape, pose) {
  const m = pose.rotMat;
  const p = pose.pos;
  const isIdentity =
    Math.abs(p[0]) < 1e-12 && Math.abs(p[1]) < 1e-12 && Math.abs(p[2]) < 1e-12 &&
    Math.abs(m[0] - 1) < 1e-12 && Math.abs(m[4] - 1) < 1e-12 && Math.abs(m[8] - 1) < 1e-12 &&
    Math.abs(m[1]) < 1e-12 && Math.abs(m[2]) < 1e-12 && Math.abs(m[3]) < 1e-12 &&
    Math.abs(m[5]) < 1e-12 && Math.abs(m[6]) < 1e-12 && Math.abs(m[7]) < 1e-12;
  if (isIdentity) return shape.clone();

  const trsf = new oc.gp_Trsf();
  try {
    trsf.SetValues(
      m[0], m[1], m[2], p[0],
      m[3], m[4], m[5], p[1],
      m[6], m[7], m[8], p[2],
    );
    const builder = new oc.BRepBuilderAPI_Transform(shape.wrapped, trsf, true);
    try {
      return replicad.cast(builder.Shape());
    } finally {
      builder.delete();
    }
  } finally {
    trsf.delete();
  }
}

/**
 * Derive physical mass, embodied energy, inertia, and optional battery capacity
 * for an `adf/1` component mounted on a link.
 */
function componentPhysics(comp) {
  const pos = comp.pos ? [...comp.pos] : [0, 0, 0];
  const rotMat = comp.rot ? flatToRows3x3(eulerToMatrix(comp.rot)) : [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  let mass_kg = 0;
  let cost_J = 0;
  let battery_Wh = 0;
  let localI = [[1e-6, 0, 0], [0, 1e-6, 0], [0, 0, 1e-6]];

  const boxProps = (size, m) => {
    const sx = size?.[0] ?? 0.2;
    const sy = size?.[1] ?? 0.2;
    const sz = size?.[2] ?? 0.2;
    return boxInertia3x3(m, sx, sy, sz);
  };

  switch (comp.type) {
    case 'battery': {
      const chem = BATTERY_CHEM[comp.chem] ?? BATTERY_CHEM.nmc;
      const vol = comp.radius
        ? Math.PI * comp.radius * comp.radius * (comp.height ?? 0.1)
        : (comp.size ? comp.size[0] * comp.size[1] * comp.size[2] : 0.006);
      mass_kg = vol * chem.density;
      cost_J = mass_kg * chem.energy * 1e6;
      battery_Wh = mass_kg * chem.wh_per_kg;
      localI = comp.size ? boxProps(comp.size, mass_kg) : sphereInertia3x3(mass_kg, comp.radius ?? 0.15);
      break;
    }
    case 'solar_panel': {
      const tech = SOLAR_TECH[comp.tech] ?? SOLAR_TECH.silicon;
      const w = comp.size?.[0] ?? 1.0;
      const d = comp.size?.[1] ?? comp.size?.[2] ?? 0.5;
      const area = comp.area_m2 ?? (w * d);
      mass_kg = area * tech.kg_per_m2;
      cost_J = area * tech.mj_per_m2 * 1e6;
      localI = boxProps([w, 0.032, d], mass_kg);
      break;
    }
    case 'tank': {
      const r = comp.radius ?? 0.3;
      const h = Math.max(comp.height ?? 2 * r, 2 * r);
      const cylH = Math.max(0, h - 2 * r);
      const area = 2 * Math.PI * r * cylH + 4 * Math.PI * r * r;
      const mat = MATERIALS[comp.material] ?? MATERIALS.aluminum;
      const shellMass = area * 0.004 * mat.density;
      const vol = Math.PI * r * r * cylH + (4 / 3) * Math.PI * r ** 3;
      const fluid = FLUIDS[comp.fluid] ?? FLUIDS.empty;
      const fluidMass = comp.prop_mass_kg ?? (vol * fluid.density);
      mass_kg = shellMass + fluidMass;
      cost_J = shellMass * mat.energy * 1e6 + fluidMass * fluid.energy * 1e6;
      localI = boxProps([2 * r, h, 2 * r], mass_kg);
      break;
    }
    case 'computer': {
      const s = comp.size ?? [0.2, 0.15, 0.3];
      mass_kg = s[0] * s[1] * s[2] * MATERIALS.electronics.density * 0.4;
      cost_J = mass_kg * MATERIALS.electronics.energy * 1e6;
      localI = boxProps(s, mass_kg);
      break;
    }
    case 'starlink': {
      const w = comp.size?.[0] ?? 0.59;
      const d = comp.size?.[1] ?? 0.38;
      mass_kg = 4.2;
      cost_J = mass_kg * MATERIALS.electronics.energy * 1e6;
      localI = boxProps([w, 0.06, d], mass_kg);
      break;
    }
    case 'antenna': {
      const r = comp.radius ?? 0.25;
      mass_kg = Math.PI * r * r * 0.005 * MATERIALS.aluminum.density + 1.5;
      cost_J = mass_kg * MATERIALS.aluminum.energy * 1e6;
      localI = sphereInertia3x3(mass_kg, r);
      break;
    }
    case 'light': {
      const r = comp.radius ?? 0.06;
      mass_kg = 0.5;
      cost_J = mass_kg * MATERIALS.electronics.energy * 1e6;
      localI = sphereInertia3x3(mass_kg, r);
      break;
    }
    case 'reactor': {
      const rg = reactorGeometry(comp);
      mass_kg = rg.mass_kg;
      cost_J = mass_kg * 80e6;
      localI = boxProps(rg.size, mass_kg);
      break;
    }
    case 'fabricator': {
      const s = comp.size ?? [1, 1, 1];
      mass_kg = s[0] * s[1] * s[2] * FABRICATOR.density;
      cost_J = mass_kg * FABRICATOR.energy * 1e6;
      localI = boxProps(s, mass_kg);
      break;
    }
    case 'co2_capture':
    case 'water_extractor':
    case 'electrolyzer':
    case 'sabatier_reactor':
    case 'smelter': {
      const spec = ISRU_APPARATUS[comp.type];
      const s = comp.size ?? [1, 1, 1];
      mass_kg = s[0] * s[1] * s[2] * spec.density;
      cost_J = mass_kg * spec.energy * 1e6;
      localI = boxProps(s, mass_kg);
      break;
    }
    case 'radiator': {
      const s = comp.size ?? [1.0, 0.03, 0.8];
      const area = comp.area_m2 ?? (s[0] * s[2]);
      mass_kg = area * 4.5;
      cost_J = mass_kg * MATERIALS.aluminum.energy * 1e6;
      localI = boxProps(s, mass_kg);
      break;
    }
    case 'heater': {
      const p = comp.power_w ?? 100;
      mass_kg = Math.max(0.2, p / 2000);
      cost_J = mass_kg * MATERIALS.copper.energy * 1e6;
      localI = sphereInertia3x3(mass_kg, 0.08);
      break;
    }
    case 'heat_exchanger': {
      const s = comp.size ?? [0.4, 0.2, 0.4];
      mass_kg = s[0] * s[1] * s[2] * MATERIALS.aluminum.density * 0.25;
      cost_J = mass_kg * MATERIALS.aluminum.energy * 1e6;
      localI = boxProps(s, mass_kg);
      break;
    }
    case 'lidar': {
      mass_kg = 1.2;
      cost_J = mass_kg * MATERIALS.electronics.energy * 1e6;
      localI = sphereInertia3x3(mass_kg, 0.07);
      break;
    }
    case 'imu': {
      mass_kg = 0.25;
      cost_J = mass_kg * MATERIALS.electronics.energy * 1e6;
      localI = sphereInertia3x3(mass_kg, 0.04);
      break;
    }
    case 'thruster': {
      const thrust = comp.thrust_n ?? 1000;
      mass_kg = Math.max(2.0, thrust / 400);
      cost_J = mass_kg * MATERIALS.titanium.energy * 1e6;
      localI = sphereInertia3x3(mass_kg, 0.15);
      break;
    }
    case 'wheel_drive':
    case 'hopper_bay':
    case 'scoop_edge':
    case 'hitch':
    case 'landing_leg':
    case 'cargo_bay':
    case 'rotor':
    default:
      // Semantic / kinematic binding components whose physical mass is already carried
      // by their parent link's B-Rep solids and joint actuators.
      break;
  }

  return {
    mass_kg,
    cost_J,
    battery_Wh,
    com: pos,
    inertia_3x3: rotateInertia3x3(localI, rotMat),
  };
}

const sharedGeometry = new GeometryCache();

/**
 * Evaluate a resolved `adf/1` design directly inside the current thread using OCCT WASM.
 * Solids and hulls seen before come from this thread's cache, or from `options.geometryCache`.
 */
export async function evaluateDesignInThread(resolved, options = {}) {
  const { oc } = await initCadKernel();
  const includeStep = options.includeStep !== false;
  const includeMeshes = options.includeMeshes !== false;
  const meshTolerance = options.meshTolerance ?? 0.015;
  const angularTolerance = options.angularTolerance ?? 0.3;
  const geometry = options.geometryCache ?? sharedGeometry;

  const deployedPoses = computeForwardKinematics(resolved, 'deployed');
  const stowedPoses = computeForwardKinematics(resolved, 'stowed');

  const links_physics = [];
  const link_meshes = {};
  const stepEntries = [];

  let totalMass = 0;
  let totalCostJ = 0;
  let totalBatteryWh = 0;
  let totalDriveW = 0;

  const componentsByLink = new Map();
  for (const comp of resolved.components ?? []) {
    if (!componentsByLink.has(comp.link)) componentsByLink.set(comp.link, []);
    componentsByLink.get(comp.link).push(comp);
  }

  const actuatorsByParentLink = new Map();
  for (const joint of actuatedJoints(resolved)) {
    if (!actuatorsByParentLink.has(joint.parent)) actuatorsByParentLink.set(joint.parent, []);
    actuatorsByParentLink.get(joint.parent).push(joint);
  }

  const deployedBBoxAcc = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  const stowedBBoxAcc = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  let worldComX = 0, worldComY = 0, worldComZ = 0;

  try {
    for (const link of resolved.links) {
      const inertiaItems = [];
      const builtSolids = [];
      const meshKeys = [];
      const solidMeshes = [];
      let linkVolume = 0;
      const linkBBoxAcc = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
      const deployedPose = deployedPoses.get(link.id);
      const stowedPose = stowedPoses.get(link.id);

      for (let si = 0; si < link.solids.length; si++) {
        const solid = link.solids[si];
        const mat = MATERIALS[solid.material] ?? MATERIALS.steel;
        // All that the box and the mesh come from; the mass also needs the density.
        const meshKey = contentKey(solid.cad, meshTolerance, angularTolerance);
        const solidKey = contentKey('solid', meshKey, mat.density);
        meshKeys.push(meshKey);
        let made = geometry.get(solidKey);
        const placing = includeStep && deployedPose;
        const shape = made && !placing ? null : buildCadShape(oc, solid.cad);
        try {
          if (!made) {
            made = {
              phys: extractShapeInertia(oc, shape, mat.density),
              bbox: shapeBoundingBox(shape),
              mesh: tessellateShape(shape, { tolerance: meshTolerance, angularTolerance }),
            };
            const { vertices, normals, triangles } = made.mesh;
            geometry.set(solidKey, made, vertices.byteLength + normals.byteLength + triangles.byteLength);
          }
          const { phys, bbox, mesh } = made;

          linkVolume += phys.volume_m3;
          totalCostJ += phys.mass_kg * mat.energy * 1e6 * (1 + ECON.structure_manufacturing_factor);
          inertiaItems.push({
            mass_kg: phys.mass_kg,
            com: phys.com,
            inertia_3x3: phys.inertia_3x3,
          });

          for (let k = 0; k < 3; k++) {
            if (bbox.min[k] < linkBBoxAcc.min[k]) linkBBoxAcc.min[k] = bbox.min[k];
            if (bbox.max[k] > linkBBoxAcc.max[k]) linkBBoxAcc.max[k] = bbox.max[k];
          }

          builtSolids.push({ solid: { cad: solid.cad }, mesh, bbox });
          if (includeMeshes) {
            solidMeshes.push({
              id: solid.id ?? `${link.id}_solid_${si}`,
              material: solid.material,
              color: solid.color ?? mat.color,
              // Copies: the worker gives these buffers away, and the cache keeps its own.
              vertices: mesh.vertices.slice(),
              normals: mesh.normals.slice(),
              triangles: mesh.triangles.slice(),
            });
          }

          if (placing) {
            const placed = transformShapeForStep(oc, shape, deployedPose);
            stepEntries.push({
              shape: placed,
              name: solid.id ? `${link.id}_${solid.id}` : `${link.id}_${si}`,
              color: solid.color ?? mat.color,
            });
          }
        } finally {
          disposeCadObject(shape);
        }
      }

      // Attached components on this link
      for (const comp of componentsByLink.get(link.id) ?? []) {
        const cp = componentPhysics(comp);
        totalCostJ += cp.cost_J;
        totalBatteryWh += cp.battery_Wh;
        if (cp.mass_kg > 0) {
          inertiaItems.push({
            mass_kg: cp.mass_kg,
            com: cp.com,
            inertia_3x3: cp.inertia_3x3,
          });
        }
      }

      // Actuators mounted on this link (parent side of actuated joints)
      for (const joint of actuatorsByParentLink.get(link.id) ?? []) {
        const m = actuatorMassKg(joint.actuator, joint.type);
        totalCostJ += m * MOTOR.energy * 1e6;
        totalDriveW += joint.actuator.power_w;
        const r = Math.max(0.03, Math.cbrt((m / MOTOR.density) / (Math.PI * 1.6)));
        inertiaItems.push({
          mass_kg: m,
          com: joint.parent_pos ? [...joint.parent_pos] : [0, 0, 0],
          inertia_3x3: sphereInertia3x3(m, r),
        });
      }

      const combined = combineInertias(inertiaItems);
      // Given only what the key holds, so nothing else about the link can change the hulls.
      // Kept packed: exact, of known size, and every reader unpacks a copy of its own.
      const hullKey = contentKey('hulls', link.collision, meshKeys);
      let packedHulls = geometry.get(hullKey);
      if (!packedHulls) {
        packedHulls = serialize(await buildLinkColliders(oc, { collision: link.collision }, builtSolids));
        geometry.set(hullKey, packedHulls, packedHulls.byteLength);
      }
      const collider_hulls = deserialize(packedHulls);
      const linkBBox = finalizeBBox(linkBBoxAcc);

      if (deployedPose) {
        expandWorldBBox(deployedBBoxAcc, linkBBox, deployedPose);
        const wComOffset = mat3Vec(deployedPose.rotMat, combined.com);
        const wCom = [
          deployedPose.pos[0] + wComOffset[0],
          deployedPose.pos[1] + wComOffset[1],
          deployedPose.pos[2] + wComOffset[2],
        ];
        worldComX += combined.mass_kg * wCom[0];
        worldComY += combined.mass_kg * wCom[1];
        worldComZ += combined.mass_kg * wCom[2];
      }
      if (stowedPose) {
        expandWorldBBox(stowedBBoxAcc, linkBBox, stowedPose);
      }

      totalMass += combined.mass_kg;
      links_physics.push({
        id: link.id,
        mass_kg: combined.mass_kg,
        volume_m3: linkVolume,
        com: combined.com,
        inertia_3x3: combined.inertia_3x3,
        principal_inertia: combined.principal_inertia,
        principal_quat: combined.principal_quat,
        bbox: { min: linkBBox.min, max: linkBBox.max },
        collider_hulls,
      });

      if (includeMeshes) {
        link_meshes[link.id] = solidMeshes;
      }
    }

    let stepBytes = null;
    if (includeStep && stepEntries.length > 0) {
      stepBytes = await exportAssemblySTEP(stepEntries);
    }

    const com = totalMass > 0
      ? [worldComX / totalMass, worldComY / totalMass, worldComZ / totalMass]
      : [0, 0, 0];

    return {
      links_physics,
      link_meshes: includeMeshes ? link_meshes : null,
      mass_kg: totalMass,
      cost_J: totalCostJ,
      com,
      bbox: finalizeBBox(deployedBBoxAcc),
      stowed_bbox: finalizeBBox(stowedBBoxAcc),
      battery_Wh: totalBatteryWh,
      drive_W: totalDriveW,
      stepBytes,
      rssBytes: ownMemoryBytes(),
    };
  } finally {
    for (const entry of stepEntries) {
      disposeCadObject(entry.shape);
    }
  }
}

if (!isMainThread && parentPort) {
  parentPort.on('message', async (msg) => {
    const { id, type, design, options } = msg;
    try {
      if (type === 'ping') {
        await initCadKernel();
        parentPort.postMessage({ id, ok: true, result: { ready: true }, rssBytes: ownMemoryBytes() });
        return;
      }
      if (type === 'evaluate') {
        const result = await evaluateDesignInThread(design, options);
        const transfers = [];
        if (result.stepBytes?.buffer) transfers.push(result.stepBytes.buffer);
        if (result.link_meshes) {
          for (const solids of Object.values(result.link_meshes)) {
            for (const s of solids) {
              transfers.push(s.vertices.buffer, s.normals.buffer, s.triangles.buffer);
            }
          }
        }
        parentPort.postMessage({ id, ok: true, result, rssBytes: result.rssBytes }, transfers);
        return;
      }
      throw new Error(`Unknown CAD worker message type "${type}"`);
    } catch (err) {
      parentPort.postMessage({
        id,
        ok: false,
        error: err?.message ?? String(err),
        stack: err?.stack,
        rssBytes: ownMemoryBytes(),
      });
    }
  });
}
