// Pure-JS forward kinematics for `adf/1` articulated designs in ADF Y-up frame.
// Zero `node:*` imports so it runs identically in Node CAD workers, exporters, and the browser client.

import { eulerToMatrix } from '../design.js';
import { jointToSI } from '../v3/contract.js';
import { mat3ToQuatWxyz } from './inertia.js';

const IDENTITY_MAT3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

export function mat3Mul(a, b) {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

export function mat3Transpose(m) {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

export function mat3Vec(m, v) {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

/** Rodrigues rotation matrix for unit axis `u` and angle `theta` (radians). */
export function axisAngleToMat3(axis, theta) {
  if (!axis || Math.abs(theta) < 1e-15) return IDENTITY_MAT3.slice();
  const len = Math.hypot(axis[0], axis[1], axis[2]) || 1;
  const x = axis[0] / len, y = axis[1] / len, z = axis[2] / len;
  const c = Math.cos(theta), s = Math.sin(theta), t = 1 - c;
  return [
    t * x * x + c,     t * x * y - s * z, t * x * z + s * y,
    t * x * y + s * z, t * y * y + c,     t * y * z - s * x,
    t * x * z - s * y, t * y * z + s * x, t * z * z + c,
  ];
}

function flatToRows3x3(m) {
  return [
    [m[0], m[1], m[2]],
    [m[3], m[4], m[5]],
    [m[6], m[7], m[8]],
  ];
}

export function composeTransform(a, b) {
  const rb = mat3Vec(a.rotMat, b.pos);
  return {
    pos: [a.pos[0] + rb[0], a.pos[1] + rb[1], a.pos[2] + rb[2]],
    rotMat: mat3Mul(a.rotMat, b.rotMat),
  };
}

export function invertTransform(t) {
  const Rt = mat3Transpose(t.rotMat);
  const p = mat3Vec(Rt, t.pos);
  return {
    pos: [-p[0], -p[1], -p[2]],
    rotMat: Rt,
  };
}

/**
 * Compute world-frame poses `{ pos: [x,y,z], rotMat: number[9], quat: [w,x,y,z] }`
 * for every link in a resolved `adf/1` design in ADF Y-up frame.
 *
 * @param {object} design - Resolved `adf/1` design
 * @param {'deployed' | 'stowed' | Record<string, number>} stateOrQ - 'deployed' (q=0), 'stowed' (joint.stowed_q), or map `{ [jointId]: q_si }`
 * @returns {Map<string, { pos: number[], rotMat: number[], quat: number[] }>}
 */
export function computeForwardKinematics(design, stateOrQ = 'deployed') {
  const links = Array.isArray(design?.links) ? design.links : [];
  const joints = Array.isArray(design?.joints) ? design.joints : [];
  const rootLink = links.find((l) => l.root) ?? links[0];
  const poses = new Map();
  if (!rootLink) return poses;

  const rootPos = rootLink.pos ? [...rootLink.pos] : [0, 0, 0];
  const rootMat = rootLink.rot ? eulerToMatrix(rootLink.rot) : IDENTITY_MAT3.slice();
  poses.set(rootLink.id, {
    pos: rootPos,
    rotMat: rootMat,
    quat: mat3ToQuatWxyz(flatToRows3x3(rootMat)),
  });

  const childrenByParent = new Map();
  for (const j of joints) {
    if (!childrenByParent.has(j.parent)) childrenByParent.set(j.parent, []);
    childrenByParent.get(j.parent).push(j);
  }

  const queue = [rootLink.id];
  const visited = new Set([rootLink.id]);
  while (queue.length > 0) {
    const parentId = queue.shift();
    const parentPose = poses.get(parentId);
    const outJoints = childrenByParent.get(parentId) ?? [];
    for (const joint of outJoints) {
      if (visited.has(joint.child)) continue;
      visited.add(joint.child);

      const jsi = jointToSI(joint);
      const tParentJ = {
        pos: jsi.parent_pos,
        rotMat: joint.parent_rot ? eulerToMatrix(joint.parent_rot) : IDENTITY_MAT3.slice(),
      };
      const tChildJ = {
        pos: jsi.child_pos,
        rotMat: joint.child_rot ? eulerToMatrix(joint.child_rot) : IDENTITY_MAT3.slice(),
      };

      let q = 0;
      if (stateOrQ === 'stowed') q = jsi.stowed_q_si;
      else if (stateOrQ && typeof stateOrQ === 'object' && typeof stateOrQ[joint.id] === 'number') {
        q = stateOrQ[joint.id];
      }

      let tMotion = { pos: [0, 0, 0], rotMat: IDENTITY_MAT3.slice() };
      if ((joint.type === 'revolute' || joint.type === 'continuous') && jsi.axis && q !== 0) {
        tMotion = { pos: [0, 0, 0], rotMat: axisAngleToMat3(jsi.axis, q) };
      } else if (joint.type === 'prismatic' && jsi.axis && q !== 0) {
        tMotion = { pos: [jsi.axis[0] * q, jsi.axis[1] * q, jsi.axis[2] * q], rotMat: IDENTITY_MAT3.slice() };
      }

      // T_child = T_parent * T_parent_j * T_motion(q) * inv(T_child_j)
      const worldJ = composeTransform(parentPose, tParentJ);
      const afterMotion = composeTransform(worldJ, tMotion);
      const childT = composeTransform(afterMotion, invertTransform(tChildJ));
      poses.set(joint.child, {
        pos: childT.pos,
        rotMat: childT.rotMat,
        quat: mat3ToQuatWxyz(flatToRows3x3(childT.rotMat)),
      });
      queue.push(joint.child);
    }
  }

  // Fallback for any link without a joint path (shouldn't happen on validated designs)
  for (const link of links) {
    if (!poses.has(link.id)) {
      const p = link.pos ? [...link.pos] : [0, 0, 0];
      const m = link.rot ? eulerToMatrix(link.rot) : IDENTITY_MAT3.slice();
      poses.set(link.id, { pos: p, rotMat: m, quat: mat3ToQuatWxyz(flatToRows3x3(m)) });
    }
  }

  return poses;
}

/**
 * Transform an axis-aligned local bounding box `{ min, max }` by a pose `{ pos, rotMat }`
 * and expand the accumulator `acc` (`{ min: [x,y,z], max: [x,y,z] }`).
 */
export function expandWorldBBox(acc, localBBox, pose) {
  const { min, max } = localBBox;
  const xs = [min[0], max[0]];
  const ys = [min[1], max[1]];
  const zs = [min[2], max[2]];
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const w = mat3Vec(pose.rotMat, [x, y, z]);
        const wx = w[0] + pose.pos[0];
        const wy = w[1] + pose.pos[1];
        const wz = w[2] + pose.pos[2];
        if (wx < acc.min[0]) acc.min[0] = wx;
        if (wy < acc.min[1]) acc.min[1] = wy;
        if (wz < acc.min[2]) acc.min[2] = wz;
        if (wx > acc.max[0]) acc.max[0] = wx;
        if (wy > acc.max[1]) acc.max[1] = wy;
        if (wz > acc.max[2]) acc.max[2] = wz;
      }
    }
  }
}

export function finalizeBBox(acc) {
  if (!Number.isFinite(acc.min[0])) {
    return { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] };
  }
  return {
    min: [...acc.min],
    max: [...acc.max],
    size: [
      acc.max[0] - acc.min[0],
      acc.max[1] - acc.min[1],
      acc.max[2] - acc.min[2],
    ],
  };
}
