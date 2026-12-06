// First-principles structural stress, joint-load, and Starship bay stowing validation
// for `adf/1` designs (Orchestrator 3).
//
// Physics model:
// - Gravity: Mars surface g = 3.721 m/s^2 (`MARS.g`), plus 2.5 g landing/bump shock
//   load factor (`SHOCK_LOAD_FACTOR = 2.5` -> 9.3025 m/s^2), plus peak joint actuator
//   effort (`max_effort`).
// - Link stress: cantilever bending (M / Z), axial (F / A), direct shear (1.5 V / A),
//   combined via von Mises equivalent stress against material yield (`MATERIALS[mat].yield`).
//   Supports solid rectangular, solid circular, hollow box shell, and hollow tube shell
//   section moduli.
// - Joint limits: checks actuator static/holding effort against `joint.actuator.max_effort`
//   and joint structural bearing capacity against mating link cross-section & yield.
// - Stowing: forward kinematics at `joint.stowed_q` (`jointToSI`) verifying Starship cargo
//   bay envelope (`STARSHIP`) and non-adjacent link self-overlap clearance.

import { MARS, STARSHIP } from '../constants.js';
import { MATERIALS, BATTERY_CHEM, FABRICATOR, ISRU_APPARATUS, SOLAR_TECH } from '../materials.js';
import { eulerToMatrix, reactorGeometry } from '../design.js';
import { RADIATOR_DEFAULTS } from '../thermal-materials.js';
import {
  actuatorMassKg,
  isAdf1,
  jointToSI,
  resolveAdf1Params,
} from '../v3/contract.js';
import { registerV3Stage } from '../v3/pipeline.js';

export const SHOCK_LOAD_FACTOR = 2.5;
export const MARS_SHOCK_ACCEL_MPS2 = MARS.g * SHOCK_LOAD_FACTOR; // 9.3025 m/s^2
export const MARGINAL_SAFETY_FACTOR = 1.5;
export const STOWED_OVERLAP_TOL_M = 0.02;
export const STOWED_OVERLAP_VOL_FRAC = 0.05;

const IDENTITY_MAT3 = Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]);
const EPS = 1e-12;

// ---------- 3D rigid-body math ----------

function add3(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function sub3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function scale3(v, s) {
  return [v[0] * s, v[1] * s, v[2] * s];
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function norm3(v) {
  return Math.hypot(v[0], v[1], v[2]);
}

function mat3Vec(m, v) {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

function mat3Mul(a, b) {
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

function mat3Transpose(m) {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

/** Right-handed Rodrigues rotation matrix around unit `axis` by `angleRad`. */
export function axisAngleToMat3(axis, angleRad) {
  const len = norm3(axis);
  if (!(len > EPS) || Math.abs(angleRad) < EPS) return [...IDENTITY_MAT3];
  const ux = axis[0] / len;
  const uy = axis[1] / len;
  const uz = axis[2] / len;
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const t = 1 - c;
  return [
    t * ux * ux + c,      t * ux * uy - s * uz, t * ux * uz + s * uy,
    t * ux * uy + s * uz, t * uy * uy + c,      t * uy * uz - s * ux,
    t * ux * uz - s * uy, t * uy * uz + s * ux, t * uz * uz + c,
  ];
}

function composeTransform(t1, t2) {
  return {
    pos: add3(t1.pos, mat3Vec(t1.rot, t2.pos)),
    rot: mat3Mul(t1.rot, t2.rot),
  };
}

function invertTransform(t) {
  const rot = mat3Transpose(t.rot);
  return { pos: scale3(mat3Vec(rot, t.pos), -1), rot };
}

function emptyBbox() {
  return {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  };
}

function isValidBbox(b) {
  return b && Array.isArray(b.min) && Array.isArray(b.max)
    && Number.isFinite(b.min[0]) && Number.isFinite(b.max[0])
    && b.max[0] >= b.min[0] && b.max[1] >= b.min[1] && b.max[2] >= b.min[2];
}

function mergeBbox(dst, src) {
  if (!isValidBbox(src)) return dst;
  for (let i = 0; i < 3; i++) {
    if (src.min[i] < dst.min[i]) dst.min[i] = src.min[i];
    if (src.max[i] > dst.max[i]) dst.max[i] = src.max[i];
  }
  return dst;
}

function transformBbox(bbox, tf) {
  const out = emptyBbox();
  if (!isValidBbox(bbox)) return out;
  const { min, max } = bbox;
  for (let ix = 0; ix < 2; ix++) {
    for (let iy = 0; iy < 2; iy++) {
      for (let iz = 0; iz < 2; iz++) {
        const pt = [ix ? max[0] : min[0], iy ? max[1] : min[1], iz ? max[2] : min[2]];
        const w = add3(tf.pos, mat3Vec(tf.rot, pt));
        for (let a = 0; a < 3; a++) {
          if (w[a] < out.min[a]) out.min[a] = w[a];
          if (w[a] > out.max[a]) out.max[a] = w[a];
        }
      }
    }
  }
  return out;
}

function bboxSize(b) {
  return [
    Math.max(0, b.max[0] - b.min[0]),
    Math.max(0, b.max[1] - b.min[1]),
    Math.max(0, b.max[2] - b.min[2]),
  ];
}

function bboxCenter(b) {
  return [
    0.5 * (b.min[0] + b.max[0]),
    0.5 * (b.min[1] + b.max[1]),
    0.5 * (b.min[2] + b.max[2]),
  ];
}

function bboxVolume(b) {
  if (!isValidBbox(b)) return 0;
  const [dx, dy, dz] = bboxSize(b);
  return dx * dy * dz;
}

function bboxIntersection(a, b) {
  if (!isValidBbox(a) || !isValidBbox(b)) return null;
  const min = [Math.max(a.min[0], b.min[0]), Math.max(a.min[1], b.min[1]), Math.max(a.min[2], b.min[2])];
  const max = [Math.min(a.max[0], b.max[0]), Math.min(a.max[1], b.max[1]), Math.min(a.max[2], b.max[2])];
  if (max[0] <= min[0] || max[1] <= min[1] || max[2] <= min[2]) return null;
  return { min, max };
}

// ---------- Analytical CAD solid geometry extractor ----------

function sketchBounds2D(sketch) {
  if (!sketch || typeof sketch !== 'object') return { min: [-0.25, -0.25], max: [0.25, 0.25], area: 0.25, shape: 'box', radius: null };
  const cx = sketch.center?.[0] ?? 0;
  const cy = sketch.center?.[1] ?? 0;
  switch (sketch.kind) {
    case 'rect':
    case 'rounded_rect': {
      const w = sketch.size?.[0] ?? 0.5;
      const h = sketch.size?.[1] ?? 0.5;
      return { min: [cx - w / 2, cy - h / 2], max: [cx + w / 2, cy + h / 2], area: w * h, shape: 'box', radius: null };
    }
    case 'circle': {
      const r = sketch.radius ?? 0.25;
      return { min: [cx - r, cy - r], max: [cx + r, cy + r], area: Math.PI * r * r, shape: 'cylinder', radius: r };
    }
    case 'polygon': {
      const pts = Array.isArray(sketch.points) ? sketch.points : [];
      if (pts.length < 3) return { min: [-0.1, -0.1], max: [0.1, 0.1], area: 0.04, shape: 'generic', radius: null };
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, area2 = 0;
      for (let i = 0; i < pts.length; i++) {
        const [x, y] = pts[i];
        const [nx, ny] = pts[(i + 1) % pts.length];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        area2 += x * ny - nx * y;
      }
      return { min: [minX, minY], max: [maxX, maxY], area: Math.max(1e-6, Math.abs(area2) * 0.5), shape: 'generic', radius: null };
    }
    case 'path': {
      const pts = [];
      if (Array.isArray(sketch.start)) pts.push(sketch.start);
      for (const seg of sketch.segments ?? []) if (Array.isArray(seg?.to)) pts.push(seg.to);
      if (pts.length < 2) return { min: [-0.1, -0.1], max: [0.1, 0.1], area: 0.04, shape: 'generic', radius: null };
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const [x, y] of pts) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      return { min: [minX, minY], max: [maxX, maxY], area: Math.max(1e-6, (maxX - minX) * (maxY - minY)), shape: 'generic', radius: null };
    }
    default:
      return { min: [-0.25, -0.25], max: [0.25, 0.25], area: 0.25, shape: 'generic', radius: null };
  }
}

function planeToBbox(bounds2d, plane, depthMin, depthMax) {
  const [u0, v0] = bounds2d.min;
  const [u1, v1] = bounds2d.max;
  if (plane === 'XZ') return { min: [u0, depthMin, v0], max: [u1, depthMax, v1] };
  if (plane === 'YZ') return { min: [depthMin, u0, v0], max: [depthMax, u1, v1] };
  // Default 'XY'
  return { min: [u0, v0, depthMin], max: [u1, v1, depthMax] };
}

/** Recursively extract local bbox, volume, CoM, shape, and shell thickness from an `adf/1` CAD node. */
export function estimateCadNodeGeometry(cad) {
  if (!cad || typeof cad !== 'object') {
    return {
      bbox: { min: [-0.1, -0.1, -0.1], max: [0.1, 0.1, 0.1] },
      volume_m3: 0.008,
      com: [0, 0, 0],
      shape: 'box',
      radius: null,
      shell_thickness: null,
    };
  }

  let local;
  switch (cad.op) {
    case 'box': {
      const [sx, sy, sz] = cad.size;
      local = {
        bbox: { min: [-sx / 2, -sy / 2, -sz / 2], max: [sx / 2, sy / 2, sz / 2] },
        volume_m3: sx * sy * sz,
        com: [0, 0, 0],
        shape: 'box',
        radius: null,
        shell_thickness: null,
      };
      break;
    }
    case 'wedge': {
      const [sx, sy, sz] = cad.size;
      local = {
        bbox: { min: [-sx / 2, -sy / 2, -sz / 2], max: [sx / 2, sy / 2, sz / 2] },
        volume_m3: 0.5 * sx * sy * sz,
        com: [-sx / 6, -sy / 6, 0],
        shape: 'box',
        radius: null,
        shell_thickness: null,
      };
      break;
    }
    case 'cylinder': {
      const r1 = cad.radius;
      const r2 = cad.radius_top ?? r1;
      const r = Math.max(r1, r2);
      const h = cad.height;
      const vol = (Math.PI * h / 3) * (r1 * r1 + r1 * r2 + r2 * r2);
      local = {
        bbox: { min: [-r, -h / 2, -r], max: [r, h / 2, r] },
        volume_m3: vol,
        com: [0, 0, 0],
        shape: 'cylinder',
        radius: 0.5 * (r1 + r2),
        shell_thickness: null,
      };
      break;
    }
    case 'capsule': {
      const r = cad.radius;
      const h = Math.max(cad.height, 2 * r);
      const vol = Math.PI * r * r * Math.max(0, h - 2 * r) + (4 / 3) * Math.PI * r ** 3;
      local = {
        bbox: { min: [-r, -h / 2, -r], max: [r, h / 2, r] },
        volume_m3: vol,
        com: [0, 0, 0],
        shape: 'cylinder',
        radius: r,
        shell_thickness: null,
      };
      break;
    }
    case 'sphere': {
      const r = cad.radius;
      local = {
        bbox: { min: [-r, -r, -r], max: [r, r, r] },
        volume_m3: (4 / 3) * Math.PI * r ** 3,
        com: [0, 0, 0],
        shape: 'sphere',
        radius: r,
        shell_thickness: null,
      };
      break;
    }
    case 'hemisphere': {
      const r = cad.radius;
      local = {
        bbox: { min: [-r, 0, -r], max: [r, r, r] },
        volume_m3: (2 / 3) * Math.PI * r ** 3,
        com: [0, (3 / 8) * r, 0],
        shape: 'sphere',
        radius: r,
        shell_thickness: null,
      };
      break;
    }
    case 'extrude': {
      const plane = cad.plane ?? 'XY';
      const b2 = sketchBounds2D(cad.sketch);
      const d = cad.depth;
      const bbox = planeToBbox(b2, plane, -d / 2, d / 2);
      local = {
        bbox,
        volume_m3: Math.max(1e-6, b2.area * d),
        com: bboxCenter(bbox),
        shape: b2.shape,
        radius: b2.radius,
        shell_thickness: null,
      };
      break;
    }
    case 'revolve': {
      const b2 = sketchBounds2D(cad.sketch);
      const rMax = Math.max(Math.abs(b2.min[0]), Math.abs(b2.max[0]), 0.01);
      const rMid = Math.max(0.01, 0.5 * (Math.abs(b2.min[0]) + Math.abs(b2.max[0])));
      const hMin = b2.min[1], hMax = b2.max[1];
      const frac = (cad.angle ?? 360) / 360;
      const vol = Math.max(1e-6, 2 * Math.PI * rMid * b2.area * frac);
      let bbox;
      if (cad.axis === 'X') bbox = { min: [hMin, -rMax, -rMax], max: [hMax, rMax, rMax] };
      else if (cad.axis === 'Z') bbox = { min: [-rMax, -rMax, hMin], max: [rMax, rMax, hMax] };
      else bbox = { min: [-rMax, hMin, -rMax], max: [rMax, hMax, rMax] };
      local = {
        bbox,
        volume_m3: vol,
        com: bboxCenter(bbox),
        shape: 'cylinder',
        radius: rMax,
        shell_thickness: null,
      };
      break;
    }
    case 'loft': {
      const plane = cad.plane ?? 'XY';
      const secs = Array.isArray(cad.sections) ? cad.sections : [];
      let minO = Infinity, maxO = -Infinity;
      let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity;
      let areaSum = 0;
      for (const s of secs) {
        const b2 = sketchBounds2D(s?.sketch);
        minO = Math.min(minO, s.offset);
        maxO = Math.max(maxO, s.offset);
        u0 = Math.min(u0, b2.min[0]);
        v0 = Math.min(v0, b2.min[1]);
        u1 = Math.max(u1, b2.max[0]);
        v1 = Math.max(v1, b2.max[1]);
        areaSum += b2.area;
      }
      const span = Math.max(1e-3, maxO - minO);
      const avgArea = secs.length > 0 ? areaSum / secs.length : 0.04;
      const bbox = planeToBbox({ min: [u0, v0], max: [u1, v1] }, plane, minO, maxO);
      local = {
        bbox,
        volume_m3: Math.max(1e-6, avgArea * span),
        com: bboxCenter(bbox),
        shape: 'generic',
        radius: null,
        shell_thickness: null,
      };
      break;
    }
    case 'shell': {
      const inner = estimateCadNodeGeometry(cad.target);
      const t = Math.max(1e-4, cad.thickness);
      const [dx, dy, dz] = bboxSize(inner.bbox);
      const innerBoxVol = Math.max(0, dx - 2 * t) * Math.max(0, dy - 2 * t) * Math.max(0, dz - 2 * t);
      const outerBoxVol = Math.max(EPS, dx * dy * dz);
      const hollowFrac = Math.max(0.02, Math.min(1, 1 - innerBoxVol / outerBoxVol));
      local = {
        ...inner,
        volume_m3: Math.max(1e-6, inner.volume_m3 * hollowFrac),
        shell_thickness: t,
      };
      break;
    }
    case 'fillet':
    case 'chamfer':
    case 'transform': {
      local = estimateCadNodeGeometry(cad.target);
      break;
    }
    case 'boolean': {
      const a = estimateCadNodeGeometry(cad.a);
      const bs = (Array.isArray(cad.b) ? cad.b : [cad.b]).map(estimateCadNodeGeometry);
      if (cad.mode === 'union') {
        const bbox = mergeBbox(emptyBbox(), a.bbox);
        let vol = a.volume_m3;
        let comWeighted = scale3(a.com, a.volume_m3);
        for (const b of bs) {
          mergeBbox(bbox, b.bbox);
          vol += b.volume_m3;
          comWeighted = add3(comWeighted, scale3(b.com, b.volume_m3));
        }
        local = {
          bbox,
          volume_m3: Math.max(1e-6, vol),
          com: vol > EPS ? scale3(comWeighted, 1 / vol) : a.com,
          shape: a.shape,
          radius: a.radius,
          shell_thickness: a.shell_thickness,
        };
      } else if (cad.mode === 'cut') {
        let cutVol = 0;
        for (const b of bs) {
          const inter = bboxIntersection(a.bbox, b.bbox);
          if (inter) cutVol += Math.min(b.volume_m3, bboxVolume(inter));
        }
        local = {
          ...a,
          volume_m3: Math.max(a.volume_m3 * 0.1, a.volume_m3 - cutVol),
        };
      } else {
        let bbox = a.bbox;
        let minVol = a.volume_m3;
        for (const b of bs) {
          const inter = bboxIntersection(bbox, b.bbox);
          if (inter) bbox = inter;
          minVol = Math.min(minVol, b.volume_m3);
        }
        local = {
          bbox,
          volume_m3: Math.max(1e-6, Math.min(minVol, bboxVolume(bbox))),
          com: bboxCenter(bbox),
          shape: a.shape,
          radius: a.radius,
          shell_thickness: a.shell_thickness,
        };
      }
      break;
    }
    default:
      local = {
        bbox: { min: [-0.1, -0.1, -0.1], max: [0.1, 0.1, 0.1] },
        volume_m3: 0.008,
        com: [0, 0, 0],
        shape: 'generic',
        radius: null,
        shell_thickness: null,
      };
  }

  // Apply local CAD node pos/rot if present
  if (cad.pos || cad.rot) {
    const tf = {
      pos: cad.pos ?? [0, 0, 0],
      rot: cad.rot ? eulerToMatrix(cad.rot) : IDENTITY_MAT3,
    };
    return {
      ...local,
      bbox: transformBbox(local.bbox, tf),
      com: add3(tf.pos, mat3Vec(tf.rot, local.com)),
    };
  }
  return local;
}

/** Estimate mass (kg) and local bbox of a functional/V3 component attached to a link. */
export function estimateComponentMassAndBbox(comp) {
  if (!comp || typeof comp !== 'object') return { mass_kg: 0, pos: [0, 0, 0], bbox: null };
  const pos = Array.isArray(comp.pos) ? comp.pos : [0, 0, 0];
  let mass_kg = 0;
  let half = [0.1, 0.1, 0.1];

  switch (comp.type) {
    case 'battery': {
      const chem = BATTERY_CHEM[comp.chem] ?? BATTERY_CHEM.nmc;
      let vol = 0.006;
      if (Array.isArray(comp.size)) {
        vol = comp.size[0] * comp.size[1] * comp.size[2];
        half = [comp.size[0] / 2, comp.size[1] / 2, comp.size[2] / 2];
      } else if (comp.radius) {
        const h = comp.height ?? 0.2;
        vol = Math.PI * comp.radius * comp.radius * h;
        half = [comp.radius, h / 2, comp.radius];
      }
      mass_kg = vol * chem.density;
      break;
    }
    case 'fabricator': {
      const s = Array.isArray(comp.size) ? comp.size : [1, 1, 1];
      mass_kg = s[0] * s[1] * s[2] * FABRICATOR.density;
      half = [s[0] / 2, s[1] / 2, s[2] / 2];
      break;
    }
    case 'co2_capture':
    case 'water_extractor':
    case 'electrolyzer':
    case 'sabatier_reactor':
    case 'smelter': {
      const app = ISRU_APPARATUS[comp.type];
      const s = Array.isArray(comp.size) ? comp.size : [1, 1, 1];
      mass_kg = s[0] * s[1] * s[2] * app.density;
      half = [s[0] / 2, s[1] / 2, s[2] / 2];
      break;
    }
    case 'reactor': {
      const rg = reactorGeometry(comp);
      mass_kg = rg.mass_kg;
      half = rg.size.map((d) => d / 2);
      break;
    }
    case 'solar_panel': {
      const tech = SOLAR_TECH[comp.tech] ?? SOLAR_TECH.silicon;
      const sx = Array.isArray(comp.size) ? comp.size[0] : 1;
      const sz = Array.isArray(comp.size) ? (comp.size[1] ?? 1) : 1;
      mass_kg = sx * sz * tech.kg_per_m2;
      half = [sx / 2, 0.02, sz / 2];
      break;
    }
    case 'radiator': {
      const area = comp.area_m2 ?? (Array.isArray(comp.size)
        ? Math.max(comp.size[0] * comp.size[1], comp.size[0] * comp.size[2], comp.size[1] * comp.size[2])
        : 1.0);
      mass_kg = area * RADIATOR_DEFAULTS.areal_mass_kg_per_m2;
      half = Array.isArray(comp.size)
        ? [comp.size[0] / 2, comp.size[1] / 2, comp.size[2] / 2]
        : [Math.sqrt(area) / 2, 0.02, Math.sqrt(area) / 2];
      break;
    }
    case 'heater': {
      mass_kg = Math.max(0.2, (comp.power_w ?? 150) / 500);
      half = [0.08, 0.05, 0.08];
      break;
    }
    case 'heat_exchanger': {
      const area = comp.area_m2 ?? 0.5;
      mass_kg = Math.max(1.5, area * 8);
      half = Array.isArray(comp.size) ? comp.size.map((d) => d / 2) : [0.25, 0.15, 0.25];
      break;
    }
    case 'computer': {
      const s = Array.isArray(comp.size) ? comp.size : [0.2, 0.15, 0.2];
      mass_kg = s[0] * s[1] * s[2] * MATERIALS.electronics.density * 0.5;
      half = [s[0] / 2, s[1] / 2, s[2] / 2];
      break;
    }
    case 'starlink': {
      const sx = Array.isArray(comp.size) ? comp.size[0] : 0.59;
      const sz = Array.isArray(comp.size) ? (comp.size[1] ?? 0.38) : 0.38;
      mass_kg = 4.2 * (sx * sz) / (0.59 * 0.38);
      half = [sx / 2, 0.03, sz / 2];
      break;
    }
    case 'lidar':
    case 'imu': {
      mass_kg = comp.type === 'lidar' ? 1.2 : 0.15;
      half = comp.type === 'lidar' ? [0.06, 0.06, 0.06] : [0.03, 0.02, 0.03];
      break;
    }
    case 'tank': {
      const r = comp.radius ?? 0.4;
      const h = comp.height ?? 1.0;
      mass_kg = (2 * Math.PI * r * h + 4 * Math.PI * r * r) * 0.004 * MATERIALS.aluminum.density;
      half = [r, h / 2, r];
      break;
    }
    case 'thruster': {
      mass_kg = Math.max(2, (comp.thrust_n ?? 1000) / 800);
      half = [0.2, 0.3, 0.2];
      break;
    }
    default: {
      if (Array.isArray(comp.size) && comp.size.length === 3) {
        half = [comp.size[0] / 2, comp.size[1] / 2, comp.size[2] / 2];
      }
      mass_kg = 0;
    }
  }

  const bbox = {
    min: [pos[0] - half[0], pos[1] - half[1], pos[2] - half[2]],
    max: [pos[0] + half[0], pos[1] + half[1], pos[2] + half[2]],
  };
  return { mass_kg, pos, bbox };
}

function isPlaceholderBbox(lp) {
  if (!lp?.bbox || !isValidBbox(lp.bbox)) return true;
  if (Array.isArray(lp.collider_hulls) && lp.collider_hulls.length > 0) return false;
  const { min, max } = lp.bbox;
  return Math.abs(min[0] + 0.5) < 1e-9 && Math.abs(min[1] + 0.5) < 1e-9 && Math.abs(min[2] + 0.5) < 1e-9
    && Math.abs(max[0] - 0.5) < 1e-9 && Math.abs(max[1] - 0.5) < 1e-9 && Math.abs(max[2] - 0.5) < 1e-9;
}

// ---------- Forward kinematics ----------

/**
 * Compute world transforms for all links and joints in an `adf/1` kinematic tree.
 * @param {object} design Resolved `adf/1` design
 * @param {Map<string, number>} [qByJointId] Joint coordinates in SI (radians or metres)
 */
export function computeForwardKinematics(design, qByJointId = new Map()) {
  const linkById = new Map(design.links.map((l) => [l.id, l]));
  const root = design.links.find((l) => l.root === true) ?? design.links[0];
  const childrenByParent = new Map();
  for (const j of design.joints ?? []) {
    if (!childrenByParent.has(j.parent)) childrenByParent.set(j.parent, []);
    childrenByParent.get(j.parent).push(j);
  }

  const linkTransforms = new Map();
  const jointFrames = new Map();
  const rootTf = {
    pos: Array.isArray(root.pos) ? [...root.pos] : [0, 0, 0],
    rot: root.rot ? eulerToMatrix(root.rot) : [...IDENTITY_MAT3],
  };
  linkTransforms.set(root.id, rootTf);

  const queue = [root.id];
  while (queue.length > 0) {
    const parentId = queue.shift();
    const tParent = linkTransforms.get(parentId);
    for (const j of childrenByParent.get(parentId) ?? []) {
      if (!linkById.has(j.child)) continue;
      const jSI = jointToSI(j);
      const q = qByJointId.has(j.id) ? qByJointId.get(j.id) : 0;
      const tPJ = {
        pos: jSI.parent_pos,
        rot: j.parent_rot ? eulerToMatrix(j.parent_rot) : [...IDENTITY_MAT3],
      };
      const tCJ = {
        pos: jSI.child_pos,
        rot: j.child_rot ? eulerToMatrix(j.child_rot) : [...IDENTITY_MAT3],
      };

      const tJoint = composeTransform(tParent, tPJ);
      const axisWorld = jSI.axis ? mat3Vec(tJoint.rot, jSI.axis) : null;
      jointFrames.set(j.id, {
        pos: tJoint.pos,
        rot: tJoint.rot,
        axisWorld,
        q_si: q,
        jSI,
      });

      let tQ;
      if (j.type === 'revolute' || j.type === 'continuous') {
        tQ = { pos: [0, 0, 0], rot: axisAngleToMat3(jSI.axis, q) };
      } else if (j.type === 'prismatic') {
        tQ = { pos: scale3(jSI.axis, q), rot: [...IDENTITY_MAT3] };
      } else {
        tQ = { pos: [0, 0, 0], rot: [...IDENTITY_MAT3] };
      }

      const tChild = composeTransform(composeTransform(tJoint, tQ), invertTransform(tCJ));
      linkTransforms.set(j.child, tChild);
      queue.push(j.child);
    }
  }

  return { rootId: root.id, linkTransforms, jointFrames };
}

// ---------- Cross-section & section modulus ----------

/**
 * Compute cross-sectional area `A` (m^2) and elastic section modulus `Z` (m^3)
 * for bending about the weak/loading plane given bounding dimensions `[dx, dy, dz]`,
 * primary span axis index `spanAxis`, shape hint, and optional `shellThickness`.
 */
export function computeSectionProperties(size, spanAxis, { shape = 'box', shellThickness = null } = {}) {
  const transverse = [];
  for (let i = 0; i < 3; i++) {
    if (i !== spanAxis) transverse.push(Math.max(1e-4, size[i]));
  }
  // Use the smaller transverse dimension as conservative bending depth `h`, larger as `b`,
  // unless bending is primarily vertical (y-axis). We compute both strong and weak axis
  // moduli and govern bending with the smaller (conservative) modulus for slender beams.
  const b = Math.max(transverse[0], transverse[1]);
  const h = Math.min(transverse[0], transverse[1]);
  const t = Number.isFinite(shellThickness) && shellThickness > 0 ? shellThickness : null;

  if (shape === 'cylinder' || shape === 'sphere') {
    const R = Math.max(1e-4, 0.5 * h);
    if (t !== null && t < R) {
      const ri = Math.max(0, R - t);
      const A = Math.PI * (R * R - ri * ri);
      const I = (Math.PI / 4) * (R ** 4 - ri ** 4);
      const Z = I / R;
      return { A: Math.max(1e-8, A), Z: Math.max(1e-11, Z), Z_strong: Math.max(1e-11, Z), b: 2 * R, h: 2 * R, hollow: true };
    }
    const A = Math.PI * R * R;
    const Z = (Math.PI / 4) * R ** 3;
    return { A: Math.max(1e-8, A), Z: Math.max(1e-11, Z), Z_strong: Math.max(1e-11, Z), b: 2 * R, h: 2 * R, hollow: false };
  }

  // Rectangular solid or hollow box section
  if (t !== null && 2 * t < h) {
    const bi = Math.max(0, b - 2 * t);
    const hi = Math.max(0, h - 2 * t);
    const A = Math.max(1e-8, b * h - bi * hi);
    const I_weak = (b * h ** 3 - bi * hi ** 3) / 12;
    const I_strong = (h * b ** 3 - hi * bi ** 3) / 12;
    const Z_weak = I_weak / (h / 2);
    const Z_strong = I_strong / (b / 2);
    return { A, Z: Math.max(1e-11, Z_weak), Z_strong: Math.max(1e-11, Z_strong), b, h, hollow: true };
  }

  const A = Math.max(1e-8, b * h);
  const Z_weak = (b * h * h) / 6;
  const Z_strong = (h * b * b) / 6;
  return { A, Z: Math.max(1e-11, Z_weak), Z_strong: Math.max(1e-11, Z_strong), b, h, hollow: false };
}

/** Check whether a bounding box of dimensions `[dx, dy, dz]` fits inside the Starship cylindrical bay. */
export function checkStarshipBayFit(bbox, massKg = 0, bay = STARSHIP) {
  if (!isValidBbox(bbox)) {
    return { fits: false, fits_upright: false, mass_ok: false, dims_m: [0, 0, 0], diameter_m: 0, height_m: 0 };
  }
  const dims = bboxSize(bbox);
  const uprightDiam = Math.hypot(dims[0], dims[2]);
  const uprightH = dims[1];
  const mass_ok = massKg <= bay.payload_kg + 1e-6;
  const fits_upright = mass_ok
    && uprightDiam <= bay.bay_diameter_m + 1e-6
    && uprightH <= bay.bay_height_m + 1e-6;

  // Test all 3 principal axis orientations inside the cylindrical bay
  let fits_any = false;
  for (let up = 0; up < 3; up++) {
    const o1 = (up + 1) % 3;
    const o2 = (up + 2) % 3;
    if (dims[up] <= bay.bay_height_m + 1e-6 && Math.hypot(dims[o1], dims[o2]) <= bay.bay_diameter_m + 1e-6) {
      fits_any = true;
      break;
    }
  }
  return {
    fits: mass_ok && fits_any,
    fits_upright,
    mass_ok,
    dims_m: dims,
    diameter_m: uprightDiam,
    height_m: uprightH,
  };
}

// ---------- Main structural & stowing analyzer ----------

/**
 * Evaluate structural stress, joint loads, and Starship bay stowing clearance for an `adf/1` design.
 *
 * @param {object} rawDesign `adf/1` design (resolved or with `$params`)
 * @param {object} [stats] Pipeline stats object (may contain `stats.v3.links_physics`)
 * @param {object} [options] Optional overrides (`shock_factor`, `gravity_mps2`, `bay`)
 */
export function analyzeStructural(rawDesign, stats = null, options = {}) {
  if (!isAdf1(rawDesign)) {
    throw new TypeError('analyzeStructural requires an adf/1 design');
  }
  const paramRes = resolveAdf1Params(rawDesign);
  const design = paramRes.resolved ?? rawDesign;

  const g = options.gravity_mps2 ?? MARS.g;
  const shockFactor = options.shock_factor ?? SHOCK_LOAD_FACTOR;
  const aShock = g * shockFactor;
  const bay = options.bay ?? STARSHIP;

  const lpMap = new Map(
    (stats?.v3?.links_physics ?? []).map((lp) => [lp.id, lp]),
  );

  // 1. Per-link physical properties (solids + components)
  const linkInfo = new Map();
  let totalMassKg = 0;

  for (const link of design.links) {
    const solidBbox = emptyBbox();
    let solidMass = 0;
    let solidComSum = [0, 0, 0];
    let primaryShape = 'box';
    let shellThickness = null;
    let maxSolidVol = -1;
    const structuralYields = [];
    const allYields = [];

    for (const solid of link.solids ?? []) {
      const mat = MATERIALS[solid.material] ?? MATERIALS.steel;
      const geom = estimateCadNodeGeometry(solid.cad);
      const m = geom.volume_m3 * mat.density;
      mergeBbox(solidBbox, geom.bbox);
      solidMass += m;
      solidComSum = add3(solidComSum, scale3(geom.com, m));
      allYields.push(mat.yield);
      if (solid.material !== 'insulation') structuralYields.push(mat.yield);
      if (geom.volume_m3 > maxSolidVol) {
        maxSolidVol = geom.volume_m3;
        primaryShape = geom.shape;
        shellThickness = geom.shell_thickness;
      }
    }

    const lp = lpMap.get(link.id);
    const useLpGeom = lp && !isPlaceholderBbox(lp);
    const bodyMass = (lp && Number.isFinite(lp.mass_kg) && lp.mass_kg > 0 && useLpGeom) ? lp.mass_kg : solidMass;
    const bodyBbox = useLpGeom ? lp.bbox : (isValidBbox(solidBbox) ? solidBbox : { min: [-0.1, -0.1, -0.1], max: [0.1, 0.1, 0.1] });
    const bodyCom = useLpGeom && Array.isArray(lp.com)
      ? [...lp.com]
      : (solidMass > EPS ? scale3(solidComSum, 1 / solidMass) : bboxCenter(bodyBbox));

    // Attach component masses & bounding boxes on this link
    let compMass = 0;
    let compComSum = [0, 0, 0];
    const fullBbox = mergeBbox(emptyBbox(), bodyBbox);
    for (const comp of design.components ?? []) {
      if (comp.link !== link.id) continue;
      const cm = estimateComponentMassAndBbox(comp);
      if (cm.mass_kg > 0) {
        compMass += cm.mass_kg;
        compComSum = add3(compComSum, scale3(cm.pos, cm.mass_kg));
      }
      if (cm.bbox) mergeBbox(fullBbox, cm.bbox);
    }

    // Governing yield strength (MPa): weakest non-insulation structural solid (or weakest overall)
    const yieldMPa = structuralYields.length > 0
      ? Math.min(...structuralYields)
      : (allYields.length > 0 ? Math.min(...allYields) : MATERIALS.steel.yield);

    const linkMass = bodyMass + compMass;
    const linkCom = linkMass > EPS
      ? scale3(add3(scale3(bodyCom, bodyMass), compComSum), 1 / linkMass)
      : bodyCom;

    totalMassKg += linkMass;
    linkInfo.set(link.id, {
      id: link.id,
      root: link.root === true,
      mass_kg: linkMass,
      body_mass_kg: bodyMass,
      com_local: linkCom,
      body_bbox: bodyBbox,
      full_bbox: fullBbox,
      shape: primaryShape,
      shell_thickness: shellThickness,
      yield_MPa: yieldMPa,
    });
  }

  // Add actuator masses onto parent/child links (split 50/50 at joint pivot for CoM fidelity)
  for (const j of design.joints ?? []) {
    if (!j.actuator) continue;
    const mAct = actuatorMassKg(j.actuator, j.type);
    totalMassKg += mAct;
    const childInfo = linkInfo.get(j.child);
    if (childInfo) {
      const jPosChild = j.child_pos ?? [0, 0, 0];
      const newMass = childInfo.mass_kg + mAct;
      childInfo.com_local = newMass > EPS
        ? scale3(add3(scale3(childInfo.com_local, childInfo.mass_kg), scale3(jPosChild, mAct)), 1 / newMass)
        : childInfo.com_local;
      childInfo.mass_kg = newMass;
    }
  }

  // 2. Deployed forward kinematics (q = 0 clamped to limits)
  const qDeployed = new Map();
  const qStowed = new Map();
  for (const j of design.joints ?? []) {
    const jSI = jointToSI(j);
    let qd = 0;
    if (jSI.limits_si) qd = Math.max(jSI.limits_si[0], Math.min(jSI.limits_si[1], 0));
    qDeployed.set(j.id, qd);
    qStowed.set(j.id, jSI.stowed_q_si);
  }

  const fkDeployed = computeForwardKinematics(design, qDeployed);
  const fkStowed = computeForwardKinematics(design, qStowed);

  // Build parent -> child joint adjacency & parent joint lookup
  const childJoints = new Map();
  const parentJointOf = new Map();
  const adjacentPairs = new Set();
  for (const j of design.joints ?? []) {
    if (!childJoints.has(j.parent)) childJoints.set(j.parent, []);
    childJoints.get(j.parent).push(j);
    parentJointOf.set(j.child, j);
    const key = j.parent < j.child ? `${j.parent}|${j.child}` : `${j.child}|${j.parent}`;
    adjacentPairs.add(key);
  }

  // Compute subtree mass and world CoM in deployed configuration (post-order recursion)
  const subtreeStats = new Map();
  function computeSubtree(linkId) {
    if (subtreeStats.has(linkId)) return subtreeStats.get(linkId);
    const info = linkInfo.get(linkId);
    const tf = fkDeployed.linkTransforms.get(linkId);
    const worldCom = add3(tf.pos, mat3Vec(tf.rot, info.com_local));
    let mass = info.mass_kg;
    let weightedCom = scale3(worldCom, mass);

    for (const j of childJoints.get(linkId) ?? []) {
      const sub = computeSubtree(j.child);
      mass += sub.mass_kg;
      weightedCom = add3(weightedCom, scale3(sub.com_world, sub.mass_kg));
    }
    const res = {
      mass_kg: mass,
      com_world: mass > EPS ? scale3(weightedCom, 1 / mass) : worldCom,
    };
    subtreeStats.set(linkId, res);
    return res;
  }
  computeSubtree(fkDeployed.rootId);

  // 3. Evaluate link stresses and joint loads
  const linkReports = [];
  const failed_links = [];
  const jointReports = [];
  const failed_joints = [];
  const warnings = [];
  let max_stress_ratio = 0;

  // Evaluate each link
  for (const link of design.links) {
    const info = linkInfo.get(link.id);
    const sub = subtreeStats.get(link.id);
    const pj = parentJointOf.get(link.id);
    const size = bboxSize(info.body_bbox);
    // Primary span axis = longest dimension of link solid bbox
    let spanAxis = 0;
    if (size[1] > size[spanAxis]) spanAxis = 1;
    if (size[2] > size[spanAxis]) spanAxis = 2;

    const sec = computeSectionProperties(size, spanAxis, {
      shape: info.shape,
      shellThickness: info.shell_thickness,
    });
    const yieldPa = info.yield_MPa * 1e6;

    let bendingMoment_Nm = 0;
    let axialForce_N = 0;
    let shearForce_N = 0;
    let leverArm_m = 0;

    if (!pj) {
      // Root link: simply-supported frame/chassis bending across its horizontal span + axial shock
      const horizSpan = Math.max(size[0], size[2]);
      const F_shock = sub.mass_kg * aShock;
      // For compact blocks (height >= span/2), bending is modest; for long slender frames, M = F*L/8
      bendingMoment_Nm = (F_shock * horizSpan) / 8;
      // Check vertical bending plane (height = size[1], width = smaller horiz dim)
      const rootHeight = Math.max(1e-4, size[1]);
      const rootWidth = Math.max(1e-4, Math.min(size[0], size[2]));
      const rootSec = computeSectionProperties([horizSpan, rootHeight, rootWidth], 0, {
        shape: info.shape,
        shellThickness: info.shell_thickness,
      });
      axialForce_N = F_shock;
      shearForce_N = F_shock * 0.5;
      leverArm_m = horizSpan * 0.5;

      // Also include reaction torques from actuated child joints
      let childActMoment = 0;
      for (const cj of childJoints.get(link.id) ?? []) {
        if (cj.actuator && cj.type !== 'prismatic') {
          childActMoment = Math.max(childActMoment, jointToSI(cj).actuator_si.max_effort);
        }
      }
      bendingMoment_Nm = Math.max(bendingMoment_Nm, childActMoment * 0.5);

      const sigmaB = bendingMoment_Nm / rootSec.Z;
      const sigmaA = axialForce_N / rootSec.A;
      const tauS = (1.5 * shearForce_N) / rootSec.A;
      const sigmaVm = Math.hypot(sigmaB + sigmaA, Math.sqrt(3) * tauS);
      const stressRatio = yieldPa > EPS ? sigmaVm / yieldPa : Infinity;
      const safetyFactor = stressRatio > EPS ? Math.min(1e6, 1 / stressRatio) : 1e6;
      max_stress_ratio = Math.max(max_stress_ratio, stressRatio);

      const rep = {
        id: link.id,
        root: true,
        subtree_mass_kg: sub.mass_kg,
        lever_arm_m: leverArm_m,
        bending_moment_Nm: bendingMoment_Nm,
        axial_force_N: axialForce_N,
        shear_force_N: shearForce_N,
        section_area_m2: rootSec.A,
        section_modulus_m3: rootSec.Z,
        hollow: rootSec.hollow,
        von_mises_MPa: sigmaVm / 1e6,
        yield_MPa: info.yield_MPa,
        stress_ratio: stressRatio,
        safety_factor: safetyFactor,
        ok: stressRatio <= 1.0,
      };
      linkReports.push(rep);
      if (!rep.ok) {
        failed_links.push({
          id: link.id,
          reason: 'yield_exceeded',
          stress_ratio: stressRatio,
          safety_factor: safetyFactor,
          von_mises_MPa: rep.von_mises_MPa,
          yield_MPa: info.yield_MPa,
        });
      } else if (safetyFactor < MARGINAL_SAFETY_FACTOR) {
        warnings.push(`link "${link.id}" has low structural safety factor (${safetyFactor.toFixed(2)})`);
      }
    } else {
      // Non-root cantilevered / articulated link loaded at parent joint pivot
      const jFrame = fkDeployed.jointFrames.get(pj.id);
      const r = sub3(sub.com_world, jFrame.pos);
      const rHoriz = Math.hypot(r[0], r[2]);
      const rMag = norm3(r);
      leverArm_m = rMag;

      const F_shock = sub.mass_kg * aShock;
      // Vertical shock creates cantilever bending F_shock * rHoriz; lateral bump shock (0.5 * F_shock)
      // bends vertical masts with lever arm |r_y|.
      const M_inertial = Math.hypot(F_shock * rHoriz, 0.5 * F_shock * Math.abs(r[1]));

      let M_act = 0;
      let F_act = 0;
      if (jFrame.jSI.actuator_si) {
        if (pj.type === 'prismatic') {
          F_act = jFrame.jSI.actuator_si.max_effort;
          // Offset perpendicular to prismatic axis produces bending
          const a = jFrame.axisWorld ?? [0, 1, 0];
          const rPerp = norm3(cross3(r, a));
          M_act = F_act * rPerp;
        } else {
          M_act = jFrame.jSI.actuator_si.max_effort;
        }
      }

      // Include peak reaction moment from actuated child joints mounted on this link
      let M_childAct = 0;
      for (const cj of childJoints.get(link.id) ?? []) {
        if (cj.actuator && cj.type !== 'prismatic') {
          M_childAct = Math.max(M_childAct, jointToSI(cj).actuator_si.max_effort);
        }
      }

      bendingMoment_Nm = Math.max(M_inertial, M_act, M_childAct);
      axialForce_N = F_shock + F_act;
      shearForce_N = F_shock;

      const sigmaB = bendingMoment_Nm / sec.Z;
      const sigmaA = axialForce_N / sec.A;
      const tauS = (1.5 * shearForce_N) / sec.A;
      const sigmaVm = Math.hypot(sigmaB + sigmaA, Math.sqrt(3) * tauS);
      const stressRatio = yieldPa > EPS ? sigmaVm / yieldPa : Infinity;
      const safetyFactor = stressRatio > EPS ? Math.min(1e6, 1 / stressRatio) : 1e6;
      max_stress_ratio = Math.max(max_stress_ratio, stressRatio);

      const rep = {
        id: link.id,
        root: false,
        parent_joint: pj.id,
        subtree_mass_kg: sub.mass_kg,
        lever_arm_m: leverArm_m,
        bending_moment_Nm: bendingMoment_Nm,
        axial_force_N: axialForce_N,
        shear_force_N: shearForce_N,
        section_area_m2: sec.A,
        section_modulus_m3: sec.Z,
        hollow: sec.hollow,
        von_mises_MPa: sigmaVm / 1e6,
        yield_MPa: info.yield_MPa,
        stress_ratio: stressRatio,
        safety_factor: safetyFactor,
        ok: stressRatio <= 1.0,
      };
      linkReports.push(rep);
      if (!rep.ok) {
        failed_links.push({
          id: link.id,
          reason: 'yield_exceeded',
          stress_ratio: stressRatio,
          safety_factor: safetyFactor,
          von_mises_MPa: rep.von_mises_MPa,
          yield_MPa: info.yield_MPa,
        });
      } else if (safetyFactor < MARGINAL_SAFETY_FACTOR) {
        warnings.push(`link "${link.id}" has low structural safety factor (${safetyFactor.toFixed(2)})`);
      }
    }
  }

  // Evaluate each joint (actuator effort limit + structural bearing capacity)
  for (const j of design.joints ?? []) {
    const jFrame = fkDeployed.jointFrames.get(j.id);
    const sub = subtreeStats.get(j.child);
    const childInfo = linkInfo.get(j.child);
    const parentInfo = linkInfo.get(j.parent);

    const r = sub3(sub.com_world, jFrame.pos);
    const Fg_static = [0, -sub.mass_kg * g, 0];
    const Fg_shock = [0, -sub.mass_kg * aShock, 0];
    const tauG_static = cross3(r, Fg_static);
    const tauG_shock = cross3(r, Fg_shock);

    let required_static_effort = 0;
    let required_shock_effort = 0;
    let bearing_moment_Nm = norm3(tauG_shock);
    const aWorld = jFrame.axisWorld;

    if (j.type === 'revolute' || j.type === 'continuous') {
      required_static_effort = Math.abs(dot3(tauG_static, aWorld));
      required_shock_effort = Math.abs(dot3(tauG_shock, aWorld));
      // Off-axis overturning moment carried by joint bearings
      const onAxis = scale3(aWorld, dot3(tauG_shock, aWorld));
      bearing_moment_Nm = Math.max(norm3(sub3(tauG_shock, onAxis)), required_shock_effort);
    } else if (j.type === 'prismatic') {
      required_static_effort = Math.abs(dot3(Fg_static, aWorld));
      required_shock_effort = Math.abs(dot3(Fg_shock, aWorld));
    }

    const max_effort = jFrame.jSI.actuator_si ? jFrame.jSI.actuator_si.max_effort : null;
    const actuator_ratio = max_effort !== null && max_effort > EPS
      ? required_static_effort / max_effort
      : 0;

    // Structural bearing capacity of the joint interface: smaller mating cross-section & yield
    const childSize = bboxSize(childInfo.body_bbox);
    const parentSize = bboxSize(parentInfo.body_bbox);
    let cSpan = 0;
    if (childSize[1] > childSize[cSpan]) cSpan = 1;
    if (childSize[2] > childSize[cSpan]) cSpan = 2;
    let pSpan = 0;
    if (parentSize[1] > parentSize[pSpan]) pSpan = 1;
    if (parentSize[2] > parentSize[pSpan]) pSpan = 2;
    const cSec = computeSectionProperties(childSize, cSpan, { shape: childInfo.shape, shellThickness: childInfo.shell_thickness });
    const pSec = computeSectionProperties(parentSize, pSpan, { shape: parentInfo.shape, shellThickness: parentInfo.shell_thickness });

    const jointA = Math.min(cSec.A, pSec.A);
    const jointZ = Math.min(cSec.Z, pSec.Z);
    const jointYieldMPa = Math.min(childInfo.yield_MPa, parentInfo.yield_MPa);
    const jointYieldPa = jointYieldMPa * 1e6;

    const F_bearing = sub.mass_kg * aShock + (j.type === 'prismatic' && max_effort ? max_effort : 0);
    const M_joint = Math.max(bearing_moment_Nm, j.type !== 'prismatic' && max_effort ? max_effort : 0);
    const sigmaBearing = Math.hypot(M_joint / jointZ + F_bearing / jointA, Math.sqrt(3) * (1.5 * F_bearing / jointA));
    const bearing_ratio = jointYieldPa > EPS ? sigmaBearing / jointYieldPa : Infinity;

    const stress_ratio = Math.max(actuator_ratio, bearing_ratio);
    const safety_factor = stress_ratio > EPS ? Math.min(1e6, 1 / stress_ratio) : 1e6;
    max_stress_ratio = Math.max(max_stress_ratio, stress_ratio);

    const reasons = [];
    if (actuator_ratio > 1.0) reasons.push('actuator_effort_exceeded');
    if (bearing_ratio > 1.0) reasons.push('bearing_yield_exceeded');

    const jRep = {
      id: j.id,
      type: j.type,
      parent: j.parent,
      child: j.child,
      required_static_effort,
      required_shock_effort,
      max_effort,
      actuator_stress_ratio: actuator_ratio,
      bearing_stress_MPa: sigmaBearing / 1e6,
      joint_yield_MPa: jointYieldMPa,
      bearing_stress_ratio: bearing_ratio,
      stress_ratio,
      safety_factor,
      ok: reasons.length === 0,
    };
    jointReports.push(jRep);

    if (!jRep.ok) {
      failed_joints.push({
        id: j.id,
        reason: reasons.join('+'),
        stress_ratio,
        safety_factor,
        required_static_effort,
        max_effort,
        bearing_stress_MPa: jRep.bearing_stress_MPa,
        joint_yield_MPa: jointYieldMPa,
      });
    } else if (safety_factor < MARGINAL_SAFETY_FACTOR) {
      warnings.push(`joint "${j.id}" has low safety factor (${safety_factor.toFixed(2)})`);
    }
  }

  // 4. Stowed forward kinematics (`stowed_q`), Starship bay fit & self-overlap clearance
  const deployedBbox = emptyBbox();
  const stowedBbox = emptyBbox();
  const stowedLinkBoxes = [];

  for (const link of design.links) {
    const info = linkInfo.get(link.id);
    const tfDep = fkDeployed.linkTransforms.get(link.id);
    const tfSto = fkStowed.linkTransforms.get(link.id);
    mergeBbox(deployedBbox, transformBbox(info.full_bbox, tfDep));
    const sFull = transformBbox(info.full_bbox, tfSto);
    const sBody = transformBbox(info.body_bbox, tfSto);
    mergeBbox(stowedBbox, sFull);
    stowedLinkBoxes.push({ id: link.id, bbox: sBody, volume: bboxVolume(sBody) });
  }

  const bayCheck = checkStarshipBayFit(stowedBbox, totalMassKg, bay);
  const stowed_collisions = [];

  for (let i = 0; i < stowedLinkBoxes.length; i++) {
    for (let k = i + 1; k < stowedLinkBoxes.length; k++) {
      const a = stowedLinkBoxes[i];
      const b = stowedLinkBoxes[k];
      const pairKey = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
      // Parent-child links legitimately meet at their shared joint
      if (adjacentPairs.has(pairKey)) continue;
      const inter = bboxIntersection(a.bbox, b.bbox);
      if (!inter) continue;
      const [ox, oy, oz] = bboxSize(inter);
      const minPen = Math.min(ox, oy, oz);
      const overlapVol = ox * oy * oz;
      const refVol = Math.max(EPS, Math.min(a.volume, b.volume));
      if (minPen > STOWED_OVERLAP_TOL_M && overlapVol / refVol > STOWED_OVERLAP_VOL_FRAC) {
        stowed_collisions.push({
          link_a: a.id,
          link_b: b.id,
          penetration_m: minPen,
          overlap_volume_m3: overlapVol,
        });
      }
    }
  }

  if (!bayCheck.fits) {
    warnings.push(
      `stowed envelope (${bayCheck.dims_m.map((d) => d.toFixed(2)).join('x')} m, ${totalMassKg.toFixed(1)} kg) exceeds Starship bay (${bay.bay_diameter_m} m dia x ${bay.bay_height_m} m, ${bay.payload_kg} kg)`,
    );
  }
  if (stowed_collisions.length > 0) {
    warnings.push(
      `stowed configuration has ${stowed_collisions.length} link self-overlap collision(s): ${stowed_collisions.map((c) => `${c.link_a}/${c.link_b}`).join(', ')}`,
    );
  }

  const min_safety_factor = max_stress_ratio > EPS ? Math.min(1e6, 1 / max_stress_ratio) : 1e6;
  const stowed_clear = bayCheck.fits && stowed_collisions.length === 0;
  const ok = failed_links.length === 0 && failed_joints.length === 0 && stowed_clear;

  return {
    ok,
    max_stress_ratio,
    min_safety_factor,
    gravity_mps2: g,
    shock_factor: shockFactor,
    shock_accel_mps2: aShock,
    total_mass_kg: totalMassKg,
    failed_joints,
    failed_links,
    links: linkReports,
    joints: jointReports,
    stowed_clear,
    bay_fits: bayCheck.fits,
    bay_fits_upright: bayCheck.fits_upright,
    stowed_bbox: stowedBbox,
    deployed_bbox: deployedBbox,
    stowed_collisions,
    warnings,
  };
}

/** V3 pipeline stage handler for `'structural'`. */
export function structuralPipelineStage(resolved, stats, options = {}) {
  const result = analyzeStructural(resolved, stats, options);
  const errors = [];
  for (const fl of result.failed_links) {
    errors.push(`structural: link "${fl.id}" failed (${fl.reason}, stress ratio ${fl.stress_ratio.toFixed(2)}, SF ${fl.safety_factor.toFixed(2)})`);
  }
  for (const fj of result.failed_joints) {
    errors.push(`structural: joint "${fj.id}" failed (${fj.reason}, stress ratio ${fj.stress_ratio.toFixed(2)}, SF ${fj.safety_factor.toFixed(2)})`);
  }
  if (!result.bay_fits) {
    errors.push('structural: stowed design does not fit inside Starship cargo bay');
  }
  if (result.stowed_collisions.length > 0) {
    errors.push(`structural: stowed self-overlap between ${result.stowed_collisions.map((c) => `${c.link_a} and ${c.link_b}`).join('; ')}`);
  }
  return {
    slot: result,
    errors,
    warnings: result.warnings,
    patch: {
      bbox: result.deployed_bbox,
      stowed_bbox: result.stowed_bbox,
    },
  };
}

export function registerStructuralStage() {
  registerV3Stage('structural', structuralPipelineStage);
}

// Auto-register when imported
registerStructuralStage();
