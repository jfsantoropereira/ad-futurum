// Pure-JS OpenUSD `.usda` and 64-byte-aligned uncompressed `.usdz` exporter for `adf/1` designs.
// Emits Z-up (`upAxis = "Z"`, `metersPerUnit = 1.0`) USD Physics scenes with:
//   - `UsdPhysics.Scene` (Mars gravity 3.721 m/s^2)
//   - `PhysicsArticulationRootAPI`, `PhysicsRigidBodyAPI`, `PhysicsMassAPI`
//   - `PhysicsCollisionAPI` + `PhysicsMeshCollisionAPI` (`convexHull`)
//   - `PhysicsRevoluteJoint` / `PhysicsPrismaticJoint` / `PhysicsFixedJoint`
//   - Rotary limits in degrees and `PhysicsDriveAPI` gains scaled by `PI/180` via `jointToSI(j).usd_drive`.

import { MATERIALS } from '../materials.js';
import { eulerToMatrix } from '../design.js';
import {
  ADF_TO_ZUP,
  adfVecToZUp,
  adfQuatToZUp,
  jointToSI,
  normalizeWheelFriction,
  tireSolref,
} from '../v3/contract.js';
import { jacobiEigen3x3, mat3ToQuatWxyz, rotateInertia3x3 } from '../cad/inertia.js';
import { computeForwardKinematics, mat3Vec } from '../cad/kinematics.js';

const R_ADF_TO_ZUP = [
  [ADF_TO_ZUP.matrix3[0], ADF_TO_ZUP.matrix3[1], ADF_TO_ZUP.matrix3[2]],
  [ADF_TO_ZUP.matrix3[3], ADF_TO_ZUP.matrix3[4], ADF_TO_ZUP.matrix3[5]],
  [ADF_TO_ZUP.matrix3[6], ADF_TO_ZUP.matrix3[7], ADF_TO_ZUP.matrix3[8]],
];

const encoder = new TextEncoder();

function fmt(n, digits = 6) {
  const v = Math.abs(n) < 1e-12 ? 0 : n;
  return Number(v.toFixed(digits)).toString();
}

function fmtTuple(arr, digits = 6) {
  return '(' + arr.map((n) => fmt(n, digits)).join(', ') + ')';
}

function usdIdent(name, fallback = 'Robot') {
  const clean = String(name || fallback).replace(/[^A-Za-z0-9_]/g, '_');
  if (!clean) return fallback;
  return /^[0-9]/.test(clean) ? '_' + clean : clean;
}

function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return [0.72, 0.74, 0.78];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function flatToRows3x3(m) {
  return [
    [m[0], m[1], m[2]],
    [m[3], m[4], m[5]],
    [m[6], m[7], m[8]],
  ];
}

function mulQuatWxyz(a, b) {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
}

/**
 * Determine USD axis token (`"X" | "Y" | "Z"`) and optional alignment rotation quaternion
 * mapping that USD axis onto the exact desired Z-up unit axis vector.
 */
function alignUsdJointAxis(axisZUp) {
  const len = Math.hypot(axisZUp[0], axisZUp[1], axisZUp[2]) || 1;
  const ux = axisZUp[0] / len, uy = axisZUp[1] / len, uz = axisZUp[2] / len;
  if (Math.abs(ux - 1) < 1e-5 && Math.abs(uy) < 1e-5 && Math.abs(uz) < 1e-5) {
    return { token: 'X', alignQuat: [1, 0, 0, 0] };
  }
  if (Math.abs(uy - 1) < 1e-5 && Math.abs(ux) < 1e-5 && Math.abs(uz) < 1e-5) {
    return { token: 'Y', alignQuat: [1, 0, 0, 0] };
  }
  if (Math.abs(uz - 1) < 1e-5 && Math.abs(ux) < 1e-5 && Math.abs(uy) < 1e-5) {
    return { token: 'Z', alignQuat: [1, 0, 0, 0] };
  }
  // Rotate canonical +Z onto u = (ux, uy, uz)
  if (uz < -1 + 1e-6) {
    return { token: 'Z', alignQuat: [0, 1, 0, 0] };
  }
  const cx = -uy, cy = ux, cz = 0; // (0,0,1) x u
  const w = 1 + uz;
  const n = Math.hypot(w, cx, cy, cz) || 1;
  return { token: 'Z', alignQuat: [w / n, cx / n, cy / n, cz / n] };
}

function zUpPrincipalInertia(linkPhys) {
  if (linkPhys?.inertia_3x3) {
    const Izup = rotateInertia3x3(linkPhys.inertia_3x3, R_ADF_TO_ZUP);
    const { eigenvalues, quat_wxyz } = jacobiEigen3x3(Izup);
    return { diaginertia: eigenvalues, quat: quat_wxyz };
  }
  const d = linkPhys?.principal_inertia ?? [0.01, 0.01, 0.01];
  return { diaginertia: [d[0], d[2], d[1]], quat: [1, 0, 0, 0] };
}

/**
 * Emit a complete OpenUSD `.usda` ASCII string for an evaluated `adf/1` design.
 */
export function exportAdf1ToUsda(resolved, stats, options = {}) {
  const gravityMag = options.gravityMagnitude ?? 3.721;
  const linkMeshes = options.linkMeshes ?? {};
  const rootName = usdIdent(resolved.name, 'Robot');

  const physicsByLink = new Map();
  for (const lp of stats?.v3?.links_physics ?? []) {
    physicsByLink.set(lp.id, lp);
  }
  const deployedPoses = computeForwardKinematics(resolved, 'deployed');

  const materials = new Map();
  const registerMaterial = (colorHex) => {
    const key = (colorHex || '#8a8f96').toLowerCase();
    const id = 'Mat_' + key.replace(/[^a-z0-9]/g, '');
    if (!materials.has(id)) {
      materials.set(id, { id, rgb: hexToRgb(key) });
    }
    return id;
  };

  // Pre-register materials from visual meshes / solids
  for (const link of resolved.links) {
    const meshes = linkMeshes[link.id] ?? [];
    for (const m of meshes) registerMaterial(m.color ?? MATERIALS[m.material]?.color);
    for (const s of link.solids) registerMaterial(s.color ?? MATERIALS[s.material]?.color);
  }

  const lines = [
    '#usda 1.0',
    '(',
    `    defaultPrim = "${rootName}"`,
    '    doc = "Exported by Ad Futurum V3 (adf/1 -> OpenUSD UsdPhysics / Isaac Sim)"',
    '    metersPerUnit = 1.0',
    '    upAxis = "Z"',
    ')',
    '',
    'def PhysicsScene "PhysicsScene"',
    '{',
    '    vector3f physics:gravityDirection = (0, 0, -1)',
    `    float physics:gravityMagnitude = ${fmt(gravityMag, 4)}`,
    '}',
    '',
  ];

  const hasJoints = Array.isArray(resolved.joints) && resolved.joints.length > 0;
  if (hasJoints) {
    lines.push(
      `def Xform "${rootName}" (`,
      '    prepend apiSchemas = ["PhysicsArticulationRootAPI"]',
      ')',
      '{',
    );
  } else {
    lines.push(`def Xform "${rootName}"`, '{');
  }

  // Materials scope
  if (materials.size > 0) {
    lines.push('    def Scope "Looks"', '    {');
    for (const mat of materials.values()) {
      lines.push(
        `        def Material "${mat.id}"`,
        '        {',
        `            token outputs:surface.connect = </${rootName}/Looks/${mat.id}/PreviewSurface.outputs:surface>`,
        '',
        '            def Shader "PreviewSurface"',
        '            {',
        '                uniform token info:id = "UsdPreviewSurface"',
        `                color3f inputs:diffuseColor = ${fmtTuple(mat.rgb, 4)}`,
        '                float inputs:metallic = 0.25',
        '                float inputs:roughness = 0.55',
        '                token outputs:surface',
        '            }',
        '        }',
      );
    }
    lines.push('    }', '');
  }

  const wheelByLink = new Map();
  for (const c of resolved.components ?? []) {
    if (c && c.type === 'wheel_drive' && typeof c.link === 'string' && !wheelByLink.has(c.link)) wheelByLink.set(c.link, c);
  }

  // Link rigid bodies (siblings under articulation root — never nested rigid bodies!)
  for (const link of resolved.links) {
    const linkPrim = usdIdent(link.id, 'Link');
    const phys = physicsByLink.get(link.id);
    const pose = deployedPoses.get(link.id) ?? { pos: [0, 0, 0], quat: [1, 0, 0, 0] };
    const posZ = adfVecToZUp(pose.pos);
    const quatZ = adfQuatToZUp(pose.quat);
    const mass = Math.max(1e-6, phys?.mass_kg ?? 1);
    const comZ = adfVecToZUp(phys?.com ?? [0, 0, 0]);
    const { diaginertia, quat: pQuat } = zUpPrincipalInertia(phys);

    lines.push(
      `    def Xform "${linkPrim}" (`,
      '        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]',
      '    )',
      '    {',
      `        double3 xformOp:translate = ${fmtTuple(posZ)}`,
      `        quatf xformOp:orient = ${fmtTuple(quatZ)}`,
      '        uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:orient"]',
      `        float physics:mass = ${fmt(mass)}`,
      `        point3f physics:centerOfMass = ${fmtTuple(comZ)}`,
      `        float3 physics:diagonalInertia = ${fmtTuple(diaginertia)}`,
      `        quatf physics:principalAxes = ${fmtTuple(pQuat)}`,
    );
    const wheel = wheelByLink.get(link.id);
    if (wheel) {
      // Tyre contact: [sliding, torsional, rolling] and SI contact stiffness/damping.
      lines.push(`        custom float3 adf:friction = ${fmtTuple(normalizeWheelFriction(wheel.friction))}`);
      const sr = tireSolref(wheel.tire_stiffness, wheel.tire_damping, { clamp: false });
      if (sr) {
        lines.push(
          `        custom float adf:tireStiffness = ${fmt(-sr[0])}`,
          `        custom float adf:tireDamping = ${fmt(-sr[1])}`,
        );
      }
    }

    // Visual meshes
    const meshes = linkMeshes[link.id] ?? [];
    if (meshes.length > 0) {
      lines.push('', '        def Xform "Visuals"', '        {');
      for (let si = 0; si < meshes.length; si++) {
        const m = meshes[si];
        if (!m?.vertices || m.vertices.length < 9 || !m.triangles || m.triangles.length < 3) continue;
        const matId = registerMaterial(m.color ?? MATERIALS[m.material]?.color);
        const pts = [];
        for (let i = 0; i < m.vertices.length; i += 3) {
          const vz = adfVecToZUp([m.vertices[i], m.vertices[i + 1], m.vertices[i + 2]]);
          pts.push(fmtTuple(vz, 5));
        }
        const triCount = m.triangles.length / 3;
        const counts = new Array(triCount).fill('3').join(', ');
        const indices = Array.from(m.triangles).join(', ');
        lines.push(
          `            def Mesh "Solid_${si}" (`,
          '                prepend apiSchemas = ["MaterialBindingAPI"]',
          '            )',
          '            {',
          `                rel material:binding = </${rootName}/Looks/${matId}>`,
          `                int[] faceVertexCounts = [${counts}]`,
          `                int[] faceVertexIndices = [${indices}]`,
          `                point3f[] points = [${pts.join(', ')}]`,
          '                uniform token subdivisionScheme = "none"',
          '            }',
        );
      }
      lines.push('        }');
    }

    // Colliders
    const hulls = phys?.collider_hulls ?? [];
    lines.push('', '        def Xform "Colliders"', '        {');
    for (let hi = 0; hi < hulls.length; hi++) {
      const col = hulls[hi];
      if (col.kind === 'box') {
        const pZ = adfVecToZUp(col.pos ?? [0, 0, 0]);
        const qZ = adfQuatToZUp(col.quat ?? [1, 0, 0, 0]);
        const scaleZ = [col.size[0], col.size[2], col.size[1]];
        lines.push(
          `            def Cube "Col_${hi}" (`,
          '                prepend apiSchemas = ["PhysicsCollisionAPI"]',
          '            )',
          '            {',
          '                double size = 1.0',
          `                double3 xformOp:translate = ${fmtTuple(pZ)}`,
          `                quatf xformOp:orient = ${fmtTuple(qZ)}`,
          `                float3 xformOp:scale = ${fmtTuple(scaleZ)}`,
          '                uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:orient", "xformOp:scale"]',
          '                token purpose = "guide"',
          '            }',
        );
      } else if (col.kind === 'sphere') {
        const pZ = adfVecToZUp(col.pos ?? [0, 0, 0]);
        lines.push(
          `            def Sphere "Col_${hi}" (`,
          '                prepend apiSchemas = ["PhysicsCollisionAPI"]',
          '            )',
          '            {',
          `                double radius = ${fmt(col.radius)}`,
          `                double3 xformOp:translate = ${fmtTuple(pZ)}`,
          '                uniform token[] xformOpOrder = ["xformOp:translate"]',
          '                token purpose = "guide"',
          '            }',
        );
      } else if (col.kind === 'cylinder') {
        const pZ = adfVecToZUp(col.pos ?? [0, 0, 0]);
        const qZ = adfQuatToZUp(col.quat ?? [1, 0, 0, 0]);
        lines.push(
          `            def Cylinder "Col_${hi}" (`,
          '                prepend apiSchemas = ["PhysicsCollisionAPI"]',
          '            )',
          '            {',
          '                uniform token axis = "Z"',
          `                double radius = ${fmt(col.radius)}`,
          `                double height = ${fmt(col.height)}`,
          `                double3 xformOp:translate = ${fmtTuple(pZ)}`,
          `                quatf xformOp:orient = ${fmtTuple(qZ)}`,
          '                uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:orient"]',
          '                token purpose = "guide"',
          '            }',
        );
      } else if (col.kind === 'capsule') {
        const pZ = adfVecToZUp(col.pos ?? [0, 0, 0]);
        const qZ = adfQuatToZUp(col.quat ?? [1, 0, 0, 0]);
        const cylH = Math.max(1e-4, col.height - 2 * col.radius);
        lines.push(
          `            def Capsule "Col_${hi}" (`,
          '                prepend apiSchemas = ["PhysicsCollisionAPI"]',
          '            )',
          '            {',
          '                uniform token axis = "Z"',
          `                double radius = ${fmt(col.radius)}`,
          `                double height = ${fmt(cylH)}`,
          `                double3 xformOp:translate = ${fmtTuple(pZ)}`,
          `                quatf xformOp:orient = ${fmtTuple(qZ)}`,
          '                uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:orient"]',
          '                token purpose = "guide"',
          '            }',
        );
      } else if (col.kind === 'convex_hull' && Array.isArray(col.vertices) && col.vertices.length >= 4) {
        const pts = col.vertices.map((pt) => fmtTuple(adfVecToZUp(pt), 5));
        const faces = Array.isArray(col.faces) && col.faces.length > 0
          ? col.faces
          : buildFallbackFanFaces(col.vertices.length);
        const counts = new Array(faces.length).fill('3').join(', ');
        const indices = faces.flat().join(', ');
        lines.push(
          `            def Mesh "Hull_${hi}" (`,
          '                prepend apiSchemas = ["PhysicsCollisionAPI", "PhysicsMeshCollisionAPI"]',
          '            )',
          '            {',
          '                uniform token physics:approximation = "convexHull"',
          '                token purpose = "guide"',
          `                int[] faceVertexCounts = [${counts}]`,
          `                int[] faceVertexIndices = [${indices}]`,
          `                point3f[] points = [${pts.join(', ')}]`,
          '                uniform token subdivisionScheme = "none"',
          '            }',
        );
      }
    }
    lines.push('        }', '    }', '');
  }

  // Joints scope
  if (hasJoints) {
    lines.push('    def Scope "Joints"', '    {');
    for (const joint of resolved.joints) {
      const jsi = jointToSI(joint);
      const jName = usdIdent(joint.id, 'Joint');
      const parentPrim = usdIdent(joint.parent, 'Parent');
      const childPrim = usdIdent(joint.child, 'Child');
      const localPos0 = adfVecToZUp(jsi.parent_pos);
      const localPos1 = adfVecToZUp(jsi.child_pos);
      let localRot0 = adfQuatToZUp(jsi.parent_quat_wxyz);
      let localRot1 = adfQuatToZUp(jsi.child_quat_wxyz);

      if (joint.type === 'fixed') {
        lines.push(
          `        def PhysicsFixedJoint "${jName}"`,
          '        {',
          `            rel physics:body0 = </${rootName}/${parentPrim}>`,
          `            rel physics:body1 = </${rootName}/${childPrim}>`,
          `            point3f physics:localPos0 = ${fmtTuple(localPos0)}`,
          `            quatf physics:localRot0 = ${fmtTuple(localRot0)}`,
          `            point3f physics:localPos1 = ${fmtTuple(localPos1)}`,
          `            quatf physics:localRot1 = ${fmtTuple(localRot1)}`,
          '        }',
        );
        continue;
      }

      const axisZ = adfVecToZUp(jsi.axis ?? [0, 0, 1]);
      const { token: axisToken, alignQuat } = alignUsdJointAxis(axisZ);
      localRot0 = mulQuatWxyz(localRot0, alignQuat);
      localRot1 = mulQuatWxyz(localRot1, alignQuat);

      const isLinear = joint.type === 'prismatic';
      const primType = isLinear ? 'PhysicsPrismaticJoint' : 'PhysicsRevoluteJoint';
      const driveKind = isLinear ? 'linear' : 'angular';
      const hasDrive = jsi.usd_drive !== null;

      if (hasDrive) {
        lines.push(
          `        def ${primType} "${jName}" (`,
          `            prepend apiSchemas = ["PhysicsDriveAPI:${driveKind}"]`,
          '        )',
        );
      } else {
        lines.push(`        def ${primType} "${jName}"`);
      }

      lines.push(
        '        {',
        `            uniform token physics:axis = "${axisToken}"`,
        `            rel physics:body0 = </${rootName}/${parentPrim}>`,
        `            rel physics:body1 = </${rootName}/${childPrim}>`,
        `            point3f physics:localPos0 = ${fmtTuple(localPos0)}`,
        `            quatf physics:localRot0 = ${fmtTuple(localRot0)}`,
        `            point3f physics:localPos1 = ${fmtTuple(localPos1)}`,
        `            quatf physics:localRot1 = ${fmtTuple(localRot1)}`,
      );

      // Limits: degrees for revolute, metres for prismatic (omitted for continuous)
      if (joint.type === 'revolute' && Array.isArray(joint.limits)) {
        lines.push(
          `            float physics:lowerLimit = ${fmt(joint.limits[0])}`,
          `            float physics:upperLimit = ${fmt(joint.limits[1])}`,
        );
      } else if (joint.type === 'prismatic' && Array.isArray(joint.limits)) {
        lines.push(
          `            float physics:lowerLimit = ${fmt(joint.limits[0])}`,
          `            float physics:upperLimit = ${fmt(joint.limits[1])}`,
        );
      }

      // Passive suspension: SI stiffness, springref in deg (rotary) or m, damping and armature.
      if (joint.joint_stiffness !== undefined) lines.push(`            custom float adf:jointStiffness = ${fmt(jsi.joint_stiffness)}`);
      if (joint.springref !== undefined) lines.push(`            custom float adf:springref = ${fmt(joint.springref)}`);
      if (joint.joint_damping !== undefined) lines.push(`            custom float adf:jointDamping = ${fmt(jsi.joint_damping)}`);
      if (joint.armature !== undefined) lines.push(`            custom float adf:armature = ${fmt(jsi.armature)}`);

      if (hasDrive) {
        const d = jsi.usd_drive;
        lines.push(
          `            uniform token drive:${driveKind}:physics:type = "force"`,
          `            float drive:${driveKind}:physics:stiffness = ${fmt(d.stiffness_usd)}`,
          `            float drive:${driveKind}:physics:damping = ${fmt(d.damping_usd)}`,
          `            float drive:${driveKind}:physics:maxForce = ${fmt(d.max_force)}`,
        );
      }

      lines.push('        }');
    }
    lines.push('    }');
  }

  // Equality constraints (loop closures, joint couplings). UsdPhysics has no equality schema,
  // so each is a Scope with typed adf: attributes; anchors and poses are Z-up like the rest.
  const equalities = Array.isArray(resolved.equality) ? resolved.equality : [];
  if (equalities.length > 0) {
    lines.push('', '    def Scope "Equalities"', '    {');
    lines.push(`        custom token[] adf:equalities = [${equalities.map((eq) => `"${eq.type}"`).join(', ')}]`);
    equalities.forEach((eq, i) => {
      lines.push(`        def Scope "Eq_${i}"`, '        {', `            custom token adf:type = "${eq.type}"`);
      if (eq.type === 'joint') {
        lines.push(
          `            custom rel adf:joint1 = </${rootName}/Joints/${usdIdent(eq.joint1, 'Joint')}>`,
          `            custom rel adf:joint2 = </${rootName}/Joints/${usdIdent(eq.joint2, 'Joint')}>`,
          `            custom float[] adf:polycoef = [${eq.polycoef.map((v) => fmt(v)).join(', ')}]`,
        );
      } else {
        lines.push(
          `            custom rel adf:body1 = </${rootName}/${usdIdent(eq.body1, 'Link')}>`,
          `            custom rel adf:body2 = </${rootName}/${usdIdent(eq.body2, 'Link')}>`,
        );
        if (eq.type === 'connect') lines.push(`            custom point3f adf:anchor = ${fmtTuple(adfVecToZUp(eq.anchor))}`);
        if (eq.type === 'weld' && Array.isArray(eq.relpose)) {
          lines.push(
            `            custom point3f adf:relposePos = ${fmtTuple(adfVecToZUp(eq.relpose.slice(0, 3)))}`,
            `            custom quatf adf:relposeRot = ${fmtTuple(adfQuatToZUp(eq.relpose.slice(3, 7)))}`,
          );
        }
      }
      if (Array.isArray(eq.solref)) lines.push(`            custom float[] adf:solref = [${eq.solref.map((v) => fmt(v)).join(', ')}]`);
      if (Array.isArray(eq.solimp)) lines.push(`            custom float[] adf:solimp = [${eq.solimp.map((v) => fmt(v)).join(', ')}]`);
      lines.push('        }');
    });
    lines.push('    }');
  }

  lines.push('}', '');
  return lines.join('\n');
}

function buildFallbackFanFaces(vertCount) {
  const faces = [];
  for (let i = 1; i + 1 < vertCount; i++) {
    faces.push([0, i, i + 1]);
  }
  return faces;
}

// ---- 64-byte-aligned uncompressed USDZ ZIP writer ---------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Pack an array of `{ name: string, data: Uint8Array | string }` into a
 * spec-compliant, 64-byte-aligned uncompressed (STORE) `.usdz` ZIP archive.
 */
export function packUsdz(entries) {
  const normalized = entries.map((e) => ({
    name: e.name,
    nameBytes: encoder.encode(e.name),
    data: typeof e.data === 'string' ? encoder.encode(e.data) : new Uint8Array(e.data),
  }));

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of normalized) {
    const { nameBytes, data } = entry;
    const crc = crc32(data);
    const localHeaderBase = 30 + nameBytes.length;
    const rem = (offset + localHeaderBase) % 64;
    let extraLen = rem === 0 ? 0 : 64 - rem;
    // Keep extra field valid per ZIP spec (4-byte header: 0x1986 + size) when non-zero
    if (extraLen > 0 && extraLen < 4) extraLen += 64;

    const localBuf = new Uint8Array(localHeaderBase + extraLen);
    const lv = new DataView(localBuf.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true);         // Version needed (2.0)
    lv.setUint16(6, 0, true);          // General purpose bit flag
    lv.setUint16(8, 0, true);          // Compression method: 0 (STORE)
    lv.setUint16(10, 0, true);         // Last mod file time
    lv.setUint16(12, 0x21, true);      // Last mod file date
    lv.setUint32(14, crc, true);       // CRC-32
    lv.setUint32(18, data.length, true); // Compressed size
    lv.setUint32(22, data.length, true); // Uncompressed size
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, extraLen, true);
    localBuf.set(nameBytes, 30);
    if (extraLen >= 4) {
      lv.setUint16(30 + nameBytes.length, 0x1986, true); // USDZ alignment extra field ID
      lv.setUint16(30 + nameBytes.length + 2, extraLen - 4, true);
    }

    const localHeaderOffset = offset;
    localParts.push(localBuf, data);
    offset += localBuf.length + data.length;

    // Central directory header
    const cdBuf = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdBuf.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central file header signature
    cv.setUint16(4, 20, true);         // Version made by
    cv.setUint16(6, 20, true);         // Version needed
    cv.setUint16(8, 0, true);          // Flags
    cv.setUint16(10, 0, true);         // Compression: STORE
    cv.setUint16(12, 0, true);         // Time
    cv.setUint16(14, 0x21, true);      // Date
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);         // Extra field length
    cv.setUint16(32, 0, true);         // Comment length
    cv.setUint16(34, 0, true);         // Disk number start
    cv.setUint16(36, 0, true);         // Internal file attributes
    cv.setUint32(38, 0, true);         // External file attributes
    cv.setUint32(42, localHeaderOffset, true);
    cdBuf.set(nameBytes, 46);
    centralParts.push(cdBuf);
  }

  const centralDirOffset = offset;
  let centralDirSize = 0;
  for (const p of centralParts) centralDirSize += p.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // End of central directory signature
  ev.setUint16(4, 0, true);          // Disk number
  ev.setUint16(6, 0, true);          // Start disk
  ev.setUint16(8, normalized.length, true);
  ev.setUint16(10, normalized.length, true);
  ev.setUint32(12, centralDirSize, true);
  ev.setUint32(16, centralDirOffset, true);
  ev.setUint16(20, 0, true);         // Comment length

  const totalSize = centralDirOffset + centralDirSize + eocd.length;
  const out = new Uint8Array(totalSize);
  let cursor = 0;
  for (const p of localParts) { out.set(p, cursor); cursor += p.length; }
  for (const p of centralParts) { out.set(p, cursor); cursor += p.length; }
  out.set(eocd, cursor);
  return out;
}

/**
 * Emit a complete 64-byte-aligned `.usdz` archive containing the `.usda` robot stage.
 */
export function exportAdf1ToUsdz(resolved, stats, options = {}) {
  const usda = exportAdf1ToUsda(resolved, stats, options);
  const rootFile = `${usdIdent(resolved.name, 'robot').toLowerCase()}.usda`;
  return packUsdz([{ name: rootFile, data: usda }]);
}
