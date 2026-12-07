// Pure-JS ROS2 / Isaac Sim URDF XML exporter for `adf/1` designs.
// Uses SI radians, Z-up frame (`ADF_TO_ZUP`), exact full 3x3 `<inertial>`,
// primitive/hull `<collision>` geometry, and canonical kinematic `<joint>` definitions.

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
import { mat3ToQuatWxyz, quatWxyzToMat3, rotateInertia3x3 } from '../cad/inertia.js';
import { composeTransform, invertTransform, mat3Vec } from '../cad/kinematics.js';

const R_ADF_TO_ZUP = [
  [ADF_TO_ZUP.matrix3[0], ADF_TO_ZUP.matrix3[1], ADF_TO_ZUP.matrix3[2]],
  [ADF_TO_ZUP.matrix3[3], ADF_TO_ZUP.matrix3[4], ADF_TO_ZUP.matrix3[5]],
  [ADF_TO_ZUP.matrix3[6], ADF_TO_ZUP.matrix3[7], ADF_TO_ZUP.matrix3[8]],
];

const IDENTITY_MAT3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function fmt(n, digits = 6) {
  const v = Math.abs(n) < 1e-12 ? 0 : n;
  return Number(v.toFixed(digits)).toString();
}

function fmtVec(arr, digits = 6) {
  return arr.map((n) => fmt(n, digits)).join(' ');
}

function escXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function hexToRgba(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return '0.72 0.74 0.78 1';
  const n = parseInt(m[1], 16);
  return `${fmt(((n >> 16) & 255) / 255, 4)} ${fmt(((n >> 8) & 255) / 255, 4)} ${fmt((n & 255) / 255, 4)} 1`;
}

function flatToRows3x3(m) {
  return [
    [m[0], m[1], m[2]],
    [m[3], m[4], m[5]],
    [m[6], m[7], m[8]],
  ];
}

/**
 * Convert unit quaternion `[w, x, y, z]` to URDF extrinsic XYZ (roll, pitch, yaw) radians:
 * R = Rz(yaw) * Ry(pitch) * Rx(roll).
 */
function quatWxyzToUrdfRpy(q) {
  const R = quatWxyzToMat3(q);
  const sinp = Math.max(-1, Math.min(1, -R[2][0]));
  const pitch = Math.asin(sinp);
  let roll, yaw;
  if (Math.abs(Math.cos(pitch)) > 1e-6) {
    roll = Math.atan2(R[2][1], R[2][2]);
    yaw = Math.atan2(R[1][0], R[0][0]);
  } else {
    roll = Math.atan2(-R[1][2], R[1][1]);
    yaw = 0;
  }
  return [roll, pitch, yaw];
}

function hullBoundsZUp(verts) {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity;
  let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (const pt of verts) {
    const v = adfVecToZUp(pt);
    if (v[0] < x0) x0 = v[0];
    if (v[0] > x1) x1 = v[0];
    if (v[1] < y0) y0 = v[1];
    if (v[1] > y1) y1 = v[1];
    if (v[2] < z0) z0 = v[2];
    if (v[2] > z1) z1 = v[2];
  }
  return {
    center: [0.5 * (x0 + x1), 0.5 * (y0 + y1), 0.5 * (z0 + z1)],
    size: [Math.max(1e-3, x1 - x0), Math.max(1e-3, y1 - y0), Math.max(1e-3, z1 - z0)],
  };
}

function emitGeomTag(col) {
  if (col.kind === 'box') {
    const pZ = adfVecToZUp(col.pos ?? [0, 0, 0]);
    const rpy = quatWxyzToUrdfRpy(adfQuatToZUp(col.quat ?? [1, 0, 0, 0]));
    const sz = [col.size[0], col.size[2], col.size[1]];
    return {
      origin: `<origin xyz="${fmtVec(pZ)}" rpy="${fmtVec(rpy)}"/>`,
      geometry: `<box size="${fmtVec(sz)}"/>`,
    };
  }
  if (col.kind === 'sphere') {
    const pZ = adfVecToZUp(col.pos ?? [0, 0, 0]);
    return {
      origin: `<origin xyz="${fmtVec(pZ)}" rpy="0 0 0"/>`,
      geometry: `<sphere radius="${fmt(col.radius)}"/>`,
    };
  }
  if (col.kind === 'cylinder' || col.kind === 'capsule') {
    const pZ = adfVecToZUp(col.pos ?? [0, 0, 0]);
    const rpy = quatWxyzToUrdfRpy(adfQuatToZUp(col.quat ?? [1, 0, 0, 0]));
    return {
      origin: `<origin xyz="${fmtVec(pZ)}" rpy="${fmtVec(rpy)}"/>`,
      geometry: `<cylinder radius="${fmt(col.radius)}" length="${fmt(col.height)}"/>`,
    };
  }
  if (col.kind === 'convex_hull' && Array.isArray(col.vertices) && col.vertices.length >= 4) {
    const b = hullBoundsZUp(col.vertices);
    return {
      origin: `<origin xyz="${fmtVec(b.center)}" rpy="0 0 0"/>`,
      geometry: `<box size="${fmtVec(b.size)}"/>`,
    };
  }
  return null;
}

// XML comments may not contain "--"; slugs and formatted numbers never do, but be safe.
function commentSafe(s) {
  return String(s).replace(/-{2,}/g, '-');
}

function eqComment(eq, i) {
  const parts = [`index="${i}"`, `type="${eq.type}"`];
  for (const k of ['body1', 'body2', 'joint1', 'joint2']) {
    if (eq[k] !== undefined) parts.push(`${k}="${escXml(eq[k])}"`);
  }
  if (eq.anchor) parts.push(`anchor_zup="${fmtVec(adfVecToZUp(eq.anchor))}"`);
  if (eq.polycoef) parts.push(`polycoef="${fmtVec(eq.polycoef)}"`);
  if (eq.relpose) {
    parts.push(`relpose_zup="${fmtVec([...adfVecToZUp(eq.relpose.slice(0, 3)), ...adfQuatToZUp(eq.relpose.slice(3, 7))])}"`);
  }
  if (eq.solref) parts.push(`solref="${fmtVec(eq.solref)}"`);
  if (eq.solimp) parts.push(`solimp="${fmtVec(eq.solimp)}"`);
  return `  <!-- adf:equality ${commentSafe(parts.join(' '))} -->`;
}

/**
 * Emit a complete ROS2 / Isaac Sim URDF XML string for an evaluated `adf/1` design.
 * URDF is a tree, so `equality` loop closures are kept as `adf:equality` comments; a linear
 * joint coupling (`polycoef` [c0, c1, 0, 0, 0]) also becomes a standard `<mimic>` on joint1.
 * Passive springs and tyre contact go into `<gazebo>` extension blocks, which URDF parsers skip.
 */
export function exportAdf1ToUrdf(resolved, stats) {
  const physicsByLink = new Map();
  for (const lp of stats?.v3?.links_physics ?? []) {
    physicsByLink.set(lp.id, lp);
  }

  const lines = [
    '<?xml version="1.0"?>',
    '<!-- Exported by Ad Futurum V3 (adf/1 -> ROS2/Isaac URDF, Z-up, SI radians) -->',
    `<robot name="${escXml(resolved.name || 'adf1_robot')}">`,
  ];

  for (const link of resolved.links) {
    const phys = physicsByLink.get(link.id);
    const mass = Math.max(1e-6, phys?.mass_kg ?? 1);
    const comZ = adfVecToZUp(phys?.com ?? [0, 0, 0]);
    const Izup = phys?.inertia_3x3
      ? rotateInertia3x3(phys.inertia_3x3, R_ADF_TO_ZUP)
      : [[0.01, 0, 0], [0, 0.01, 0], [0, 0, 0.01]];
    const colorHex = link.solids?.[0]?.color ?? MATERIALS[link.solids?.[0]?.material]?.color ?? '#8a8f96';

    lines.push(
      `  <link name="${escXml(link.id)}">`,
      '    <inertial>',
      `      <origin xyz="${fmtVec(comZ)}" rpy="0 0 0"/>`,
      `      <mass value="${fmt(mass)}"/>`,
      `      <inertia ixx="${fmt(Izup[0][0])}" ixy="${fmt(Izup[0][1])}" ixz="${fmt(Izup[0][2])}" iyy="${fmt(Izup[1][1])}" iyz="${fmt(Izup[1][2])}" izz="${fmt(Izup[2][2])}"/>`,
      '    </inertial>',
    );

    const hulls = phys?.collider_hulls ?? [];
    let emitted = 0;
    for (const col of hulls) {
      const g = emitGeomTag(col);
      if (!g) continue;
      emitted += 1;
      lines.push(
        '    <visual>',
        `      ${g.origin}`,
        `      <geometry>${g.geometry}</geometry>`,
        `      <material name="${escXml(link.id)}_mat"><color rgba="${hexToRgba(colorHex)}"/></material>`,
        '    </visual>',
        '    <collision>',
        `      ${g.origin}`,
        `      <geometry>${g.geometry}</geometry>`,
        '    </collision>',
      );
    }
    if (emitted === 0 && phys?.bbox) {
      const { min, max } = phys.bbox;
      const center = adfVecToZUp([0.5 * (min[0] + max[0]), 0.5 * (min[1] + max[1]), 0.5 * (min[2] + max[2])]);
      const sz = [
        Math.max(1e-3, max[0] - min[0]),
        Math.max(1e-3, max[2] - min[2]),
        Math.max(1e-3, max[1] - min[1]),
      ];
      lines.push(
        '    <visual>',
        `      <origin xyz="${fmtVec(center)}" rpy="0 0 0"/>`,
        `      <geometry><box size="${fmtVec(sz)}"/></geometry>`,
        `      <material name="${escXml(link.id)}_mat"><color rgba="${hexToRgba(colorHex)}"/></material>`,
        '    </visual>',
        '    <collision>',
        `      <origin xyz="${fmtVec(center)}" rpy="0 0 0"/>`,
        `      <geometry><box size="${fmtVec(sz)}"/></geometry>`,
        '    </collision>',
      );
    }

    lines.push('  </link>');
  }

  // First linear coupling per joint becomes its <mimic> (URDF allows one per joint).
  const mimicByJoint = new Map();
  for (const eq of resolved.equality ?? []) {
    if (eq.type !== 'joint' || mimicByJoint.has(eq.joint1)) continue;
    const c = eq.polycoef;
    if (c[2] === 0 && c[3] === 0 && c[4] === 0) mimicByJoint.set(eq.joint1, eq);
  }

  for (const joint of resolved.joints ?? []) {
    const jsi = jointToSI(joint);
    const tParentJ = {
      pos: jsi.parent_pos,
      rotMat: joint.parent_rot ? eulerToMatrix(joint.parent_rot) : IDENTITY_MAT3.slice(),
    };
    const tChildJ = {
      pos: jsi.child_pos,
      rotMat: joint.child_rot ? eulerToMatrix(joint.child_rot) : IDENTITY_MAT3.slice(),
    };
    const rel = composeTransform(tParentJ, invertTransform(tChildJ));
    const xyzZ = adfVecToZUp(rel.pos);
    const relQuatZ = adfQuatToZUp(mat3ToQuatWxyz(flatToRows3x3(rel.rotMat)));
    const rpy = quatWxyzToUrdfRpy(relQuatZ);

    lines.push(
      `  <joint name="${escXml(joint.id)}" type="${escXml(joint.type)}">`,
      `    <parent link="${escXml(joint.parent)}"/>`,
      `    <child link="${escXml(joint.child)}"/>`,
      `    <origin xyz="${fmtVec(xyzZ)}" rpy="${fmtVec(rpy)}"/>`,
    );

    if (joint.type !== 'fixed') {
      const axisInChildAdf = mat3Vec(tChildJ.rotMat, jsi.axis ?? [0, 0, 1]);
      const axisZ = adfVecToZUp(axisInChildAdf);
      lines.push(`    <axis xyz="${fmtVec(axisZ)}"/>`);
      if (jsi.joint_damping > 0 || joint.joint_damping !== undefined || joint.joint_stiffness !== undefined) {
        const stiffAttr = joint.joint_stiffness !== undefined ? ` stiffness="${fmt(jsi.joint_stiffness)}"` : '';
        lines.push(`    <dynamics damping="${fmt(jsi.joint_damping)}" friction="0"${stiffAttr}/>`);
      }
      const mimic = mimicByJoint.get(joint.id);
      if (mimic) {
        lines.push(`    <mimic joint="${escXml(mimic.joint2)}" multiplier="${fmt(mimic.polycoef[1])}" offset="${fmt(mimic.polycoef[0])}"/>`);
      }
      if (joint.type === 'revolute' || joint.type === 'prismatic') {
        const effort = jsi.actuator_si?.max_effort ?? 100;
        const velocity = jsi.actuator_si ? Math.max(0.5, jsi.actuator_si.power_w / Math.max(1, effort)) : 10;
        const [lo, hi] = jsi.limits_si ?? [-Math.PI, Math.PI];
        lines.push(
          `    <limit lower="${fmt(lo)}" upper="${fmt(hi)}" effort="${fmt(effort)}" velocity="${fmt(velocity)}"/>`,
        );
      } else if (jsi.actuator_si) {
        const effort = jsi.actuator_si.max_effort;
        const velocity = Math.max(0.5, jsi.actuator_si.power_w / Math.max(1, effort));
        lines.push(`    <limit effort="${fmt(effort)}" velocity="${fmt(velocity)}"/>`);
      }
    }

    lines.push('  </joint>');
  }

  // Gazebo extensions: passive joint springs and wheel tyre contact (SI kp/kd).
  for (const joint of resolved.joints ?? []) {
    if (joint.type === 'fixed') continue;
    if (joint.joint_stiffness === undefined && joint.springref === undefined && joint.armature === undefined) continue;
    const jsi = jointToSI(joint);
    lines.push(`  <gazebo reference="${escXml(joint.id)}">`);
    if (joint.joint_stiffness !== undefined) lines.push(`    <springStiffness>${fmt(jsi.joint_stiffness)}</springStiffness>`);
    if (joint.springref !== undefined) lines.push(`    <springReference>${fmt(jsi.springref_si)}</springReference>`);
    if (joint.armature !== undefined) lines.push(`    <!-- adf:armature ${fmt(jsi.armature)} -->`);
    lines.push('  </gazebo>');
  }
  const wheelLinks = new Set();
  for (const c of resolved.components ?? []) {
    if (!c || c.type !== 'wheel_drive' || wheelLinks.has(c.link)) continue;
    wheelLinks.add(c.link);
    const [mu, torsional, rolling] = normalizeWheelFriction(c.friction);
    lines.push(
      `  <gazebo reference="${escXml(c.link)}">`,
      `    <mu1>${fmt(mu)}</mu1>`,
      `    <mu2>${fmt(mu)}</mu2>`,
      `    <!-- adf:friction ${fmtVec([mu, torsional, rolling])} -->`,
    );
    const sr = tireSolref(c.tire_stiffness, c.tire_damping, { clamp: false });
    if (sr) lines.push(`    <kp>${fmt(-sr[0])}</kp>`, `    <kd>${fmt(-sr[1])}</kd>`);
    lines.push('  </gazebo>');
  }
  (resolved.equality ?? []).forEach((eq, i) => lines.push(eqComment(eq, i)));

  lines.push('</robot>', '');
  return lines.join('\n');
}
