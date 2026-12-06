// Parametric B-Rep CAD kernel built on `replicad` + `replicad-opencascadejs` (OCCT 8.0 WASM).
// Runs in pooled Node `worker_threads` with strict `.delete()` scope hygiene (`withCadScope`).
// All coordinates stay in ADF Y-up (+X east/forward, +Y up, +Z south/right), metres,
// and XYZ intrinsic Euler degrees (matching `eulerToMatrix` in `shared/design.js`).

import { createRequire } from 'node:module';
import * as replicad from 'replicad';
import opencascade from 'replicad-opencascadejs';
import { DEG_TO_RAD } from '../v3/contract.js';

let ocInitPromise = null;
let ocInstance = null;

/**
 * Lazily initialize the OCCT 8.0 WASM kernel once per worker/thread.
 */
export async function initCadKernel() {
  if (ocInstance) return { oc: ocInstance, replicad };
  if (!ocInitPromise) {
    ocInitPromise = (async () => {
      const req = createRequire(import.meta.url);
      const wasmPath = req.resolve('replicad-opencascadejs/wasm');
      const oc = await opencascade({ locateFile: () => wasmPath, print: () => {} });
      replicad.setOC(oc);
      ocInstance = oc;
      return { oc, replicad };
    })();
  }
  return ocInitPromise;
}

export function disposeCadObject(obj) {
  if (!obj) return;
  try {
    if (typeof obj.delete === 'function') obj.delete();
  } catch {
    // Guard against double-free or already-collected WASM handles
  }
}

/**
 * Deterministic `.delete()` scope for OCCT/replicad objects.
 * Any handle passed to `scope.track(obj)` is freed in reverse order on exit
 * unless explicitly detached with `scope.keep(obj)` (e.g. a returned solid).
 */
export function withCadScope(fn) {
  const tracked = [];
  const kept = new Set();
  const scope = {
    track(obj) {
      if (obj && typeof obj.delete === 'function') tracked.push(obj);
      return obj;
    },
    keep(obj) {
      if (obj) kept.add(obj);
      return obj;
    },
  };
  try {
    return fn(scope);
  } finally {
    for (let i = tracked.length - 1; i >= 0; i--) {
      const obj = tracked[i];
      if (!kept.has(obj)) disposeCadObject(obj);
    }
  }
}

function applyTransform(shape, pos, rot) {
  let cur = shape;
  const hasRot = Array.isArray(rot) && (rot[0] !== 0 || rot[1] !== 0 || rot[2] !== 0);
  const hasPos = Array.isArray(pos) && (pos[0] !== 0 || pos[1] !== 0 || pos[2] !== 0);
  if (!hasRot && !hasPos) return cur;

  if (hasRot) {
    // XYZ intrinsic Euler: Rx(rx) * Ry(ry) * Rz(rz) => apply Rz, then Ry, then Rx.
    if (rot[2]) {
      const next = cur.rotate(rot[2], [0, 0, 0], [0, 0, 1]);
      if (cur !== shape) disposeCadObject(cur);
      cur = next;
    }
    if (rot[1]) {
      const next = cur.rotate(rot[1], [0, 0, 0], [0, 1, 0]);
      if (cur !== shape) disposeCadObject(cur);
      cur = next;
    }
    if (rot[0]) {
      const next = cur.rotate(rot[0], [0, 0, 0], [1, 0, 0]);
      if (cur !== shape) disposeCadObject(cur);
      cur = next;
    }
  }
  if (hasPos) {
    const next = cur.translate(pos[0], pos[1], pos[2]);
    if (cur !== shape) disposeCadObject(cur);
    cur = next;
  }
  if (cur !== shape) disposeCadObject(shape);
  return cur;
}

/**
 * Build a 2D `replicad.Drawing` from an `adf/1` sketch object.
 */
function buildDrawing2D(sketch) {
  const cx = sketch.center?.[0] ?? 0;
  const cy = sketch.center?.[1] ?? 0;

  let drawing;
  switch (sketch.kind) {
    case 'rect': {
      drawing = replicad.drawRectangle(sketch.size[0], sketch.size[1]);
      break;
    }
    case 'rounded_rect': {
      const maxR = Math.min(sketch.size[0], sketch.size[1]) * 0.5 - 1e-5;
      const r = Math.max(1e-5, Math.min(sketch.radius, maxR));
      drawing = replicad.drawRoundedRectangle(sketch.size[0], sketch.size[1], r);
      break;
    }
    case 'circle': {
      drawing = replicad.drawCircle(sketch.radius);
      break;
    }
    case 'polygon': {
      const pts = sketch.points;
      let pen = replicad.draw(pts[0]);
      for (let i = 1; i < pts.length; i++) {
        pen = pen.lineTo(pts[i]);
      }
      drawing = pen.close();
      break;
    }
    case 'path': {
      const start = sketch.start ?? [0, 0];
      let pen = replicad.draw(start);
      for (const seg of sketch.segments) {
        const kind = seg.type ?? seg.kind ?? (seg.via ? 'arc' : seg.cp1 ? 'bezier' : 'line');
        if (kind === 'arc' && Array.isArray(seg.via)) {
          pen = pen.threePointsArcTo(seg.to, seg.via);
        } else if (kind === 'arc' && typeof seg.bulge === 'number') {
          pen = pen.bulgeArcTo(seg.to, seg.bulge);
        } else if (kind === 'bezier' && Array.isArray(seg.cp1)) {
          const cps = Array.isArray(seg.cp2) ? [seg.cp1, seg.cp2] : [seg.cp1];
          pen = pen.cubicBezierCurveTo(seg.to, cps[0], cps[1] ?? cps[0]);
        } else {
          pen = pen.lineTo(seg.to);
        }
      }
      drawing = sketch.closed === false ? pen.done() : pen.close();
      break;
    }
    default:
      throw new Error(`Unsupported sketch kind "${sketch.kind}"`);
  }

  if (cx !== 0 || cy !== 0) {
    const shifted = drawing.translate(cx, cy);
    disposeCadObject(drawing);
    drawing = shifted;
  }
  return drawing;
}

/**
 * Place a 2D drawing onto plane `'XY' | 'XZ' | 'YZ'` at coordinate `offset` along the
 * positive normal axis (`+Z` for XY, `+Y` for XZ, `+X` for YZ).
 * Note: replicad's built-in `"XZ"` plane has `zDir = [0, -1, 0]` (`yDir = [0, 0, +1]`),
 * so `sketchOnPlane('XZ', -offset)` lands at `y = +offset` with `(u, v) = (x, z)`.
 */
function sketchDrawingOnPlane(drawing, plane = 'XZ', offset = 0) {
  if (plane === 'XZ') {
    return drawing.sketchOnPlane('XZ', -offset);
  }
  return drawing.sketchOnPlane(plane, offset);
}

const FACE_DIR_MAP = {
  '+X': [1, 0, 0], '-X': [-1, 0, 0],
  '+Y': [0, 1, 0], '-Y': [0, -1, 0],
  '+Z': [0, 0, 1], '-Z': [0, 0, -1],
  front: [1, 0, 0], back: [-1, 0, 0],
  top: [0, 1, 0], bottom: [0, -1, 0],
  right: [0, 0, 1], left: [0, 0, -1],
};

function parseOpenFaceDir(spec) {
  if (typeof spec === 'string') {
    const key = spec.trim();
    return FACE_DIR_MAP[key] ?? FACE_DIR_MAP[key.toUpperCase()] ?? FACE_DIR_MAP[key.toLowerCase()] ?? null;
  }
  if (Array.isArray(spec) && spec.length === 3) {
    const len = Math.hypot(spec[0], spec[1], spec[2]);
    if (len > 1e-6) return [spec[0] / len, spec[1] / len, spec[2] / len];
  }
  return null;
}

function buildShellOp(target, thickness, openFaces) {
  const dirs = Array.isArray(openFaces)
    ? openFaces.map(parseOpenFaceDir).filter(Boolean)
    : [];

  if (dirs.length > 0) {
    const bb = target.boundingBox;
    const [[xMin, yMin, zMin], [xMax, yMax, zMax]] = bb.bounds;
    const tol = Math.max(1e-4, Math.min(xMax - xMin, yMax - yMin, zMax - zMin) * 1e-3);

    const finderFn = (finder) => {
      const filters = [];
      for (const [dx, dy, dz] of dirs) {
        if (Math.abs(dy) > 0.9) {
          const yVal = dy > 0 ? yMax : yMin;
          filters.push((f) => f.inPlane('XZ', -yVal));
        } else if (Math.abs(dx) > 0.9) {
          const xVal = dx > 0 ? xMax : xMin;
          filters.push((f) => f.inPlane('YZ', xVal));
        } else if (Math.abs(dz) > 0.9) {
          const zVal = dz > 0 ? zMax : zMin;
          filters.push((f) => f.inPlane('XY', zVal));
        } else {
          const pt = [
            dx > 0 ? xMax : dx < 0 ? xMin : 0.5 * (xMin + xMax),
            dy > 0 ? yMax : dy < 0 ? yMin : 0.5 * (yMin + yMax),
            dz > 0 ? zMax : dz < 0 ? zMin : 0.5 * (zMin + zMax),
          ];
          filters.push((f) => f.inBox(
            [pt[0] - tol, pt[1] - tol, pt[2] - tol],
            [pt[0] + tol, pt[1] + tol, pt[2] + tol],
          ));
        }
      }
      return filters.length === 1 ? filters[0](finder) : finder.either(filters);
    };
    return target.shell(thickness, finderFn);
  }

  // Closed hollow shell: inward offset cavity subtracted from outer solid.
  const bb = target.boundingBox;
  const [[xMin, yMin, zMin], [xMax, yMax, zMax]] = bb.bounds;
  const minSpan = Math.min(xMax - xMin, yMax - yMin, zMax - zMin);
  if (thickness * 2 >= minSpan - 1e-4) {
    // Wall thickness fills entire volume — return clone of solid.
    return target.clone();
  }
  const inner = replicad.makeOffset(target, -thickness);
  try {
    return target.cut(inner);
  } finally {
    disposeCadObject(inner);
  }
}

/**
 * Evaluate an `adf/1` CAD AST node into a replicad 3D B-Rep shape.
 * Caller owns the returned shape and MUST `.delete()` it when done.
 */
export function buildCadShape(oc, node) {
  let shape = withCadScope((scope) => {
    let raw;
    switch (node.op) {
      case 'box': {
        const [sx, sy, sz] = node.size;
        raw = replicad.makeBox([-sx / 2, -sy / 2, -sz / 2], [sx / 2, sy / 2, sz / 2]);
        break;
      }
      case 'wedge': {
        // Right-triangular prism: full height at +X, zero at -X, matching buildMesh.js
        const [sx, sy, sz] = node.size;
        const hx = sx / 2, hy = sy / 2, hz = sz / 2;
        const drawing = scope.track(
          replicad.draw([-hx, -hy]).lineTo([hx, -hy]).lineTo([hx, hy]).close(),
        );
        const sk = scope.track(drawing.sketchOnPlane('XY', -hz));
        raw = sk.extrude(sz);
        break;
      }
      case 'cylinder': {
        const r1 = node.radius;
        const r2 = node.radius_top ?? r1;
        const h = node.height;
        if (Math.abs(r2 - r1) < 1e-9) {
          raw = replicad.makeCylinder(r1, h, [0, -h / 2, 0], [0, 1, 0]);
        } else if (r2 <= 1e-9) {
          const drawing = scope.track(
            replicad.draw([0, -h / 2]).lineTo([r1, -h / 2]).lineTo([0, h / 2]).close(),
          );
          const sk = scope.track(drawing.sketchOnPlane('XY'));
          raw = sk.revolve([0, 1, 0]);
        } else {
          const drawing = scope.track(
            replicad.draw([0, -h / 2]).lineTo([r1, -h / 2]).lineTo([r2, h / 2]).lineTo([0, h / 2]).close(),
          );
          const sk = scope.track(drawing.sketchOnPlane('XY'));
          raw = sk.revolve([0, 1, 0]);
        }
        break;
      }
      case 'capsule': {
        const r = node.radius;
        const h = Math.max(node.height, 2 * r);
        const cylH = h - 2 * r;
        if (cylH <= 1e-6) {
          raw = replicad.makeSphere(r);
        } else {
          const d = r * Math.SQRT1_2;
          const drawing = scope.track(
            replicad.draw([0, -h / 2])
              .threePointsArcTo([r, -cylH / 2], [d, -cylH / 2 - d])
              .lineTo([r, cylH / 2])
              .threePointsArcTo([0, h / 2], [d, cylH / 2 + d])
              .close(),
          );
          const sk = scope.track(drawing.sketchOnPlane('XY'));
          raw = sk.revolve([0, 1, 0]);
        }
        break;
      }
      case 'sphere': {
        raw = replicad.makeSphere(node.radius);
        break;
      }
      case 'hemisphere': {
        // Flat circular base at y = 0, dome extends to y = +radius
        const r = node.radius;
        const d = r * Math.SQRT1_2;
        const drawing = scope.track(
          replicad.draw([0, 0]).lineTo([r, 0]).threePointsArcTo([0, r], [d, d]).close(),
        );
        const sk = scope.track(drawing.sketchOnPlane('XY'));
        raw = sk.revolve([0, 1, 0]);
        break;
      }
      case 'extrude': {
        const plane = node.plane ?? 'XZ';
        const depth = node.depth;
        const drawing = scope.track(buildDrawing2D(node.sketch));
        // Center extrusion along normal [-depth/2, +depth/2]
        const startOffset = plane === 'XZ' ? depth / 2 : -depth / 2;
        const sk = scope.track(sketchDrawingOnPlane(drawing, plane, startOffset));
        raw = sk.extrude(depth);
        break;
      }
      case 'revolve': {
        const axisName = node.axis ?? 'Y';
        const angleDeg = node.angle ?? 360;
        const plane = axisName === 'Z' ? 'XZ' : 'XY';
        const axisVec = axisName === 'X' ? [1, 0, 0] : axisName === 'Z' ? [0, 0, 1] : [0, 1, 0];
        const drawing = scope.track(buildDrawing2D(node.sketch));
        const sk = scope.track(sketchDrawingOnPlane(drawing, plane, 0));
        if (Math.abs(angleDeg - 360) < 1e-6) {
          raw = sk.revolve(axisVec);
        } else {
          const face = scope.track(sk.face());
          const pnt = scope.track(new oc.gp_Pnt(0, 0, 0));
          const dir = scope.track(new oc.gp_Dir(axisVec[0], axisVec[1], axisVec[2]));
          const ax1 = scope.track(new oc.gp_Ax1(pnt, dir));
          const mkRev = scope.track(new oc.BRepPrimAPI_MakeRevol(face.wrapped, ax1, angleDeg * DEG_TO_RAD, false));
          raw = replicad.cast(mkRev.Shape());
        }
        break;
      }
      case 'loft': {
        const plane = node.plane ?? 'XZ';
        const sorted = [...node.sections].sort((a, b) => a.offset - b.offset);
        const sketches = sorted.map((sec) => {
          const d = scope.track(buildDrawing2D(sec.sketch));
          return scope.track(sketchDrawingOnPlane(d, plane, sec.offset));
        });
        raw = sketches[0].loftWith(sketches.slice(1));
        break;
      }
      case 'boolean': {
        let acc = buildCadShape(oc, node.a);
        const operands = Array.isArray(node.b) ? node.b : [node.b];
        try {
          for (const opNode of operands) {
            const rhs = buildCadShape(oc, opNode);
            try {
              let next;
              if (node.mode === 'union') next = acc.fuse(rhs);
              else if (node.mode === 'cut') next = acc.cut(rhs);
              else if (node.mode === 'intersect') next = acc.intersect(rhs);
              else throw new Error(`Unknown boolean mode "${node.mode}"`);
              disposeCadObject(acc);
              acc = next;
            } finally {
              disposeCadObject(rhs);
            }
          }
          raw = acc;
        } catch (err) {
          disposeCadObject(acc);
          throw err;
        }
        break;
      }
      case 'shell': {
        const target = scope.track(buildCadShape(oc, node.target));
        raw = buildShellOp(target, node.thickness, node.open_faces);
        break;
      }
      case 'fillet': {
        const target = scope.track(buildCadShape(oc, node.target));
        raw = target.fillet(node.radius);
        break;
      }
      case 'chamfer': {
        const target = scope.track(buildCadShape(oc, node.target));
        raw = target.chamfer(node.distance);
        break;
      }
      case 'transform': {
        raw = buildCadShape(oc, node.target);
        break;
      }
      default:
        throw new Error(`Unsupported CAD op "${node.op}"`);
    }
    return scope.keep(raw);
  });

  shape = applyTransform(shape, node.pos, node.rot);
  return shape;
}

/**
 * Tessellate a B-Rep shape into compact TypedArrays suitable for WebGL & exporters.
 */
export function tessellateShape(shape, { tolerance = 0.015, angularTolerance = 0.3 } = {}) {
  const m = shape.mesh({ tolerance, angularTolerance });
  return {
    vertices: new Float32Array(m.vertices),
    normals: new Float32Array(m.normals),
    triangles: new Uint32Array(m.triangles),
  };
}

/**
 * Compute axis-aligned bounding box `{ min: [x,y,z], max: [x,y,z] }` of a B-Rep shape.
 */
export function shapeBoundingBox(shape) {
  const bb = shape.boundingBox;
  const [[x0, y0, z0], [x1, y1, z1]] = bb.bounds;
  return { min: [x0, y0, z0], max: [x1, y1, z1] };
}

/**
 * Export one or more named B-Rep shapes to lossless ISO 10303-21 `.step` bytes.
 */
export async function exportAssemblySTEP(namedShapes) {
  if (!Array.isArray(namedShapes) || namedShapes.length === 0) {
    throw new Error('exportAssemblySTEP: at least one shape required');
  }
  const blob = replicad.exportSTEP(namedShapes);
  const buf = await blob.arrayBuffer();
  return new Uint8Array(buf);
}

/**
 * Flatten constructive union sub-solids from a CAD node when beneficial for
 * `mode: 'subsolids'` convex collision decomposition (preserves open cavities
 * like hoppers/scoops without wrapping the cavity in a single convex hull).
 * Returns an array of leaf CAD AST nodes with accumulated transforms, or null
 * if the node cannot be decomposed constructively (e.g. a boolean cut or shell).
 */
export function collectConstructiveSubsolids(node, parentPos = null, parentRot = null) {
  const wrap = (child) => {
    if (!parentPos && !parentRot) return child;
    return { op: 'transform', ...(parentPos ? { pos: parentPos } : {}), ...(parentRot ? { rot: parentRot } : {}), target: child };
  };
  if (node.op === 'boolean' && node.mode === 'union') {
    const operands = [node.a, ...(Array.isArray(node.b) ? node.b : [node.b])];
    const out = [];
    for (const op of operands) {
      const sub = collectConstructiveSubsolids(op, node.pos, node.rot);
      for (const item of sub) out.push(wrap(item));
    }
    return out;
  }
  if (node.op === 'transform') {
    const sub = collectConstructiveSubsolids(node.target, node.pos, node.rot);
    return sub.map(wrap);
  }
  return [wrap(node)];
}
