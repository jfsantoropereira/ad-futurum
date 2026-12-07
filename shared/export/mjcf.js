// Pure-JS MuJoCo 4.1 MJCF XML exporter for `adf/1` designs.
// Emits Z-up MJCF with `<compiler angle="radian">`, `<option integrator="implicitfast" timestep="0.004" gravity="0 0 -3.721"/>`,
// exact `<inertial>` (pos, mass, diaginertia, quat), tiered convex/primitive colliders,
// kinematic joints (`jointToSI`), and `<actuator>` entries strictly in `actuatedJoints(design)` order.

import { MATERIALS } from '../materials.js';
import { eulerToMatrix } from '../design.js';
import {
  ADF_TO_ZUP,
  adfVecToZUp,
  adfQuatToZUp,
  jointToSI,
  actuatedJoints,
  normalizeWheelFriction,
  tireSolref,
  TIRE_SOLIMP,
} from '../v3/contract.js';
import { jacobiEigen3x3, mat3ToQuatWxyz, rotateInertia3x3 } from '../cad/inertia.js';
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

function hexToRgba(hex, alpha = 1) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return `0.72 0.74 0.78 ${fmt(alpha, 3)}`;
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  return `${fmt(r, 4)} ${fmt(g, 4)} ${fmt(b, 4)} ${fmt(alpha, 3)}`;
}

function flatToRows3x3(m) {
  return [
    [m[0], m[1], m[2]],
    [m[3], m[4], m[5]],
    [m[6], m[7], m[8]],
  ];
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

function computeRelativeJointBodyPose(joint) {
  const jsi = jointToSI(joint);
  const tParentJ = {
    pos: jsi.parent_pos,
    rotMat: joint.parent_rot ? eulerToMatrix(joint.parent_rot) : IDENTITY_MAT3.slice(),
  };
  const tChildJ = {
    pos: jsi.child_pos,
    rotMat: joint.child_rot ? eulerToMatrix(joint.child_rot) : IDENTITY_MAT3.slice(),
  };
  // At q = 0: T_child = T_parent * T_parent_j * inv(T_child_j)
  const rel = composeTransform(tParentJ, invertTransform(tChildJ));
  const relQuatAdf = mat3ToQuatWxyz(flatToRows3x3(rel.rotMat));
  // Joint axis expressed in child body frame: R_child_j * axis
  const axisInChildAdf = jsi.axis ? mat3Vec(tChildJ.rotMat, jsi.axis) : null;
  return {
    posZUp: adfVecToZUp(rel.pos),
    quatZUp: adfQuatToZUp(relQuatAdf),
    jointPosInChildZUp: adfVecToZUp(jsi.child_pos),
    jointAxisInChildZUp: axisInChildAdf ? adfVecToZUp(axisInChildAdf) : null,
    jsi,
  };
}

/** Passive joint attributes: damping, spring stiffness, spring neutral (rad or m) and armature. */
function passiveJointAttrs(joint, jsi) {
  let out = '';
  if (joint.joint_damping !== undefined) out += ` damping="${fmt(jsi.joint_damping)}"`;
  if (joint.joint_stiffness !== undefined) out += ` stiffness="${fmt(jsi.joint_stiffness)}"`;
  if (joint.springref !== undefined) out += ` springref="${fmt(jsi.springref_si)}"`;
  if (joint.armature !== undefined) out += ` armature="${fmt(jsi.armature)}"`;
  return out;
}

/**
 * Contact attributes for the collision geoms of every link driven by a `wheel_drive` component:
 * tyre friction always, plus a compliant direct-form solref/solimp when the tyre sets stiffness
 * or damping. Keyed by link id; the first wheel_drive on a link wins.
 */
export function wheelContactAttrsByLink(design) {
  const out = new Map();
  for (const c of design?.components ?? []) {
    if (!c || c.type !== 'wheel_drive' || typeof c.link !== 'string' || out.has(c.link)) continue;
    let attrs = ` friction="${fmtVec(normalizeWheelFriction(c.friction))}"`;
    const solref = tireSolref(c.tire_stiffness, c.tire_damping);
    if (solref) attrs += ` solref="${fmtVec(solref)}" solimp="${fmtVec(TIRE_SOLIMP)}"`;
    out.set(c.link, attrs);
  }
  return out;
}

function solAttrs(eq) {
  let out = '';
  if (Array.isArray(eq.solref)) out += ` solref="${fmtVec(eq.solref)}"`;
  if (Array.isArray(eq.solimp)) out += ` solimp="${fmtVec(eq.solimp)}"`;
  return out;
}

/**
 * MJCF `<equality>` children for `design.equality` (ADF Y-up anchors/poses converted to Z-up).
 * `prefix` namespaces body and joint names, as the multi-machine physics bubble does.
 */
export function equalityLinesMjcf(design, { prefix = '', indent = '    ' } = {}) {
  const lines = [];
  (design?.equality ?? []).forEach((eq, i) => {
    const name = escXml(`${prefix}eq_${i}_${eq.type}`);
    if (eq.type === 'connect') {
      lines.push(`${indent}<connect name="${name}" body1="${escXml(prefix + eq.body1)}" body2="${escXml(prefix + eq.body2)}" anchor="${fmtVec(adfVecToZUp(eq.anchor))}"${solAttrs(eq)}/>`);
    } else if (eq.type === 'joint') {
      lines.push(`${indent}<joint name="${name}" joint1="${escXml(prefix + eq.joint1)}" joint2="${escXml(prefix + eq.joint2)}" polycoef="${fmtVec(eq.polycoef)}"${solAttrs(eq)}/>`);
    } else if (eq.type === 'weld') {
      let rel = '';
      if (Array.isArray(eq.relpose) && eq.relpose.length === 7) {
        const pz = adfVecToZUp(eq.relpose.slice(0, 3));
        const q = eq.relpose.slice(3, 7);
        const n = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
        const qz = adfQuatToZUp(q.map((v) => v / n));
        rel = ` relpose="${fmtVec([...pz, ...qz])}"`;
      }
      lines.push(`${indent}<weld name="${name}" body1="${escXml(prefix + eq.body1)}" body2="${escXml(prefix + eq.body2)}"${rel}${solAttrs(eq)}/>`);
    }
  });
  return lines;
}

/**
 * Emit a complete MuJoCo 4.1 MJCF XML string for an evaluated `adf/1` design.
 *
 * @param {object} resolved - Resolved `adf/1` design
 * @param {object} stats - Evaluated design stats (including `stats.v3.links_physics`)
 * @param {object} [options] - `{ linkMeshes?, timestep?, gravity?, freeRoot? }`
 * @returns {string}
 */
export function exportAdf1ToMjcf(resolved, stats, options = {}) {
  const timestep = options.timestep ?? 0.004;
  const gravity = options.gravity ?? [0, 0, -3.721];
  const freeRoot = options.freeRoot ?? (resolved.kind !== 'structure');
  const linkMeshes = options.linkMeshes ?? {};

  const physicsByLink = new Map();
  for (const lp of stats?.v3?.links_physics ?? []) {
    physicsByLink.set(lp.id, lp);
  }
  const linkById = new Map(resolved.links.map((l) => [l.id, l]));
  const childrenByParent = new Map();
  for (const j of resolved.joints ?? []) {
    if (!childrenByParent.has(j.parent)) childrenByParent.set(j.parent, []);
    childrenByParent.get(j.parent).push(j);
  }
  const rootLink = resolved.links.find((l) => l.root) ?? resolved.links[0];

  const materialDefs = new Map();
  const meshAssetLines = [];
  const registerMaterial = (colorHex) => {
    const key = (colorHex || '#8a8f96').toLowerCase();
    const name = 'mat_' + key.replace(/[^a-z0-9]/g, '');
    if (!materialDefs.has(name)) {
      materialDefs.set(name, `<material name="${name}" rgba="${hexToRgba(key)}" specular="0.25" shininess="0.35"/>`);
    }
    return name;
  };

  const wheelContact = wheelContactAttrsByLink(resolved);

  // Pre-collect visual and convex-hull mesh assets
  const visualGeomsByLink = new Map();
  const collisionGeomsByLink = new Map();

  for (const link of resolved.links) {
    const vGeoms = [];
    const meshes = linkMeshes[link.id] ?? [];
    for (let si = 0; si < meshes.length; si++) {
      const m = meshes[si];
      if (!m?.vertices || m.vertices.length < 9) continue;
      const meshName = `${link.id}_vis_${si}`;
      const matName = registerMaterial(m.color ?? MATERIALS[m.material]?.color);
      const vCoords = [];
      for (let i = 0; i < m.vertices.length; i += 3) {
        const vz = adfVecToZUp([m.vertices[i], m.vertices[i + 1], m.vertices[i + 2]]);
        vCoords.push(fmt(vz[0], 5), fmt(vz[1], 5), fmt(vz[2], 5));
      }
      const fIdx = [];
      if (m.triangles && m.triangles.length >= 3) {
        for (let i = 0; i < m.triangles.length; i++) fIdx.push(String(m.triangles[i]));
      }
      const faceAttr = fIdx.length ? ` face="${fIdx.join(' ')}"` : '';
      meshAssetLines.push(`    <mesh name="${escXml(meshName)}" vertex="${vCoords.join(' ')}"${faceAttr}/>`);
      vGeoms.push(`<geom class="visual" name="${escXml(meshName)}_geom" type="mesh" mesh="${escXml(meshName)}" material="${matName}"/>`);
    }
    visualGeomsByLink.set(link.id, vGeoms);

    const cGeoms = [];
    const phys = physicsByLink.get(link.id);
    const hulls = phys?.collider_hulls ?? [];
    for (let hi = 0; hi < hulls.length; hi++) {
      const col = hulls[hi];
      const gName = `${link.id}_col_${hi}`;
      if (col.kind === 'box') {
        const posZ = adfVecToZUp(col.pos ?? [0, 0, 0]);
        const quatZ = adfQuatToZUp(col.quat ?? [1, 0, 0, 0]);
        const hs = [col.size[0] / 2, col.size[2] / 2, col.size[1] / 2];
        cGeoms.push(`<geom class="collision" name="${escXml(gName)}" type="box" pos="${fmtVec(posZ)}" quat="${fmtVec(quatZ)}" size="${fmtVec(hs)}"/>`);
      } else if (col.kind === 'sphere') {
        const posZ = adfVecToZUp(col.pos ?? [0, 0, 0]);
        cGeoms.push(`<geom class="collision" name="${escXml(gName)}" type="sphere" pos="${fmtVec(posZ)}" size="${fmt(col.radius)}"/>`);
      } else if (col.kind === 'cylinder') {
        const posZ = adfVecToZUp(col.pos ?? [0, 0, 0]);
        const quatZ = adfQuatToZUp(col.quat ?? [1, 0, 0, 0]);
        cGeoms.push(`<geom class="collision" name="${escXml(gName)}" type="cylinder" pos="${fmtVec(posZ)}" quat="${fmtVec(quatZ)}" size="${fmt(col.radius)} ${fmt(col.height / 2)}"/>`);
      } else if (col.kind === 'capsule') {
        const posZ = adfVecToZUp(col.pos ?? [0, 0, 0]);
        const quatZ = adfQuatToZUp(col.quat ?? [1, 0, 0, 0]);
        const halfCyl = Math.max(1e-4, (col.height - 2 * col.radius) / 2);
        cGeoms.push(`<geom class="collision" name="${escXml(gName)}" type="capsule" pos="${fmtVec(posZ)}" quat="${fmtVec(quatZ)}" size="${fmt(col.radius)} ${fmt(halfCyl)}"/>`);
      } else if (col.kind === 'convex_hull' && Array.isArray(col.vertices) && col.vertices.length >= 4) {
        const meshName = `${link.id}_hull_${hi}`;
        const vCoords = [];
        for (const pt of col.vertices) {
          const vz = adfVecToZUp(pt);
          vCoords.push(fmt(vz[0], 5), fmt(vz[1], 5), fmt(vz[2], 5));
        }
        meshAssetLines.push(`    <mesh name="${escXml(meshName)}" vertex="${vCoords.join(' ')}"/>`);
        cGeoms.push(`<geom class="collision" name="${escXml(gName)}" type="mesh" mesh="${escXml(meshName)}"/>`);
      }
    }
    // Fallback bounding box collider if none were generated
    if (cGeoms.length === 0 && phys?.bbox) {
      const { min, max } = phys.bbox;
      const center = adfVecToZUp([0.5 * (min[0] + max[0]), 0.5 * (min[1] + max[1]), 0.5 * (min[2] + max[2])]);
      const hs = [
        Math.max(1e-3, (max[0] - min[0]) / 2),
        Math.max(1e-3, (max[2] - min[2]) / 2),
        Math.max(1e-3, (max[1] - min[1]) / 2),
      ];
      cGeoms.push(`<geom class="collision" name="${escXml(link.id)}_col_0" type="box" pos="${fmtVec(center)}" size="${fmtVec(hs)}"/>`);
    }
    const contactAttrs = wheelContact.get(link.id);
    collisionGeomsByLink.set(
      link.id,
      contactAttrs ? cGeoms.map((g) => g.replace(/\/>$/, `${contactAttrs}/>`)) : cGeoms,
    );
  }

  // Recursive body tree emission
  const emitBody = (linkId, incomingJoint, indent) => {
    const link = linkById.get(linkId);
    const phys = physicsByLink.get(linkId);
    const lines = [];

    let posZ, quatZ, jointLine = null;
    if (!incomingJoint) {
      const rootPos = link.pos ?? [0, 0, 0];
      const rootMat = link.rot ? eulerToMatrix(link.rot) : IDENTITY_MAT3.slice();
      posZ = adfVecToZUp(rootPos);
      quatZ = adfQuatToZUp(mat3ToQuatWxyz(flatToRows3x3(rootMat)));
    } else {
      const rel = computeRelativeJointBodyPose(incomingJoint);
      posZ = rel.posZUp;
      quatZ = rel.quatZUp;
      if (incomingJoint.type !== 'fixed') {
        const jType = incomingJoint.type === 'prismatic' ? 'slide' : 'hinge';
        const limited = rel.jsi.limits_si !== null;
        const rangeAttr = limited ? ` limited="true" range="${fmt(rel.jsi.limits_si[0])} ${fmt(rel.jsi.limits_si[1])}"` : ' limited="false"';
        const dampAttr = passiveJointAttrs(incomingJoint, rel.jsi);
        const axisAttr = rel.jointAxisInChildZUp ? ` axis="${fmtVec(rel.jointAxisInChildZUp)}"` : ' axis="0 0 1"';
        jointLine = `${indent}  <joint name="${escXml(incomingJoint.id)}" type="${jType}" pos="${fmtVec(rel.jointPosInChildZUp)}"${axisAttr}${rangeAttr}${dampAttr}/>`;
      }
    }

    lines.push(`${indent}<body name="${escXml(linkId)}" pos="${fmtVec(posZ)}" quat="${fmtVec(quatZ)}">`);
    if (!incomingJoint && freeRoot) {
      lines.push(`${indent}  <freejoint name="${escXml(linkId)}_free"/>`);
    }
    if (jointLine) lines.push(jointLine);

    const mass = Math.max(1e-6, phys?.mass_kg ?? 1);
    const comZ = adfVecToZUp(phys?.com ?? [0, 0, 0]);
    const { diaginertia, quat: iQuat } = zUpPrincipalInertia(phys);
    lines.push(
      `${indent}  <inertial pos="${fmtVec(comZ)}" mass="${fmt(mass)}" diaginertia="${fmtVec(diaginertia)}" quat="${fmtVec(iQuat)}"/>`,
    );

    for (const g of visualGeomsByLink.get(linkId) ?? []) {
      lines.push(`${indent}  ${g}`);
    }
    for (const g of collisionGeomsByLink.get(linkId) ?? []) {
      lines.push(`${indent}  ${g}`);
    }

    for (const childJoint of childrenByParent.get(linkId) ?? []) {
      lines.push(emitBody(childJoint.child, childJoint, indent + '  '));
    }

    lines.push(`${indent}</body>`);
    return lines.join('\n');
  };

  // Actuators strictly in `actuatedJoints(resolved)` order (M3)
  const actuatorLines = [];
  for (const joint of actuatedJoints(resolved)) {
    const jsi = jointToSI(joint);
    const act = jsi.actuator_si;
    const fMin = -act.max_effort;
    const fMax = act.max_effort;
    const forceRange = `forcelimited="true" forcerange="${fmt(fMin)} ${fmt(fMax)}"`;
    const gearAttr = act.gear_ratio !== 1 ? ` gear="${fmt(act.gear_ratio)}"` : '';
    const actName = `act_${joint.id}`;
    if (act.mode === 'position') {
      const ctrlAttr = jsi.limits_si
        ? ` ctrllimited="true" ctrlrange="${fmt(jsi.limits_si[0])} ${fmt(jsi.limits_si[1])}"`
        : '';
      const kvAttr = act.damping > 0 ? ` kv="${fmt(act.damping)}"` : '';
      actuatorLines.push(
        `    <position name="${escXml(actName)}" joint="${escXml(joint.id)}" kp="${fmt(act.stiffness)}"${kvAttr} ${forceRange}${ctrlAttr}${gearAttr}/>`,
      );
    } else if (act.mode === 'velocity') {
      const kv = act.damping > 0 ? act.damping : 1;
      actuatorLines.push(
        `    <velocity name="${escXml(actName)}" joint="${escXml(joint.id)}" kv="${fmt(kv)}" ${forceRange}${gearAttr}/>`,
      );
    } else {
      actuatorLines.push(
        `    <motor name="${escXml(actName)}" joint="${escXml(joint.id)}" ${forceRange}${gearAttr}/>`,
      );
    }
  }

  const parts = [
    '<!-- Exported by Ad Futurum V3 (adf/1 -> MuJoCo 4.1 MJCF) -->',
    `<mujoco model="${escXml(resolved.name || 'adf1_design')}">`,
    '  <compiler angle="radian" autolimits="true"/>',
    `  <option integrator="implicitfast" timestep="${fmt(timestep, 6)}" gravity="${fmtVec(gravity, 4)}"/>`,
    '  <default>',
    '    <default class="visual">',
    '      <geom contype="0" conaffinity="0" group="2"/>',
    '    </default>',
    '    <default class="collision">',
    '      <geom contype="1" conaffinity="1" group="3" friction="0.8 0.02 0.002"/>',
    '    </default>',
    '  </default>',
  ];

  if (materialDefs.size > 0 || meshAssetLines.length > 0) {
    parts.push('  <asset>');
    for (const line of materialDefs.values()) parts.push(`    ${line}`);
    for (const line of meshAssetLines) parts.push(line);
    parts.push('  </asset>');
  }

  parts.push('  <worldbody>');
  if (rootLink) {
    parts.push(emitBody(rootLink.id, null, '    '));
  }
  parts.push('  </worldbody>');

  const eqLines = equalityLinesMjcf(resolved);
  if (eqLines.length > 0) {
    parts.push('  <equality>', ...eqLines, '  </equality>');
  }

  if (actuatorLines.length > 0) {
    parts.push('  <actuator>');
    parts.push(...actuatorLines);
    parts.push('  </actuator>');
  }

  parts.push('</mujoco>', '');
  return parts.join('\n');
}
