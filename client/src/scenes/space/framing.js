import { MathUtils, Matrix4, Quaternion, Vector3 } from 'three';
import { SUN_RADIUS } from './ephemeris.js';

const NORTH = new Vector3(0, 1, 0);
const ORIGIN = new Vector3();

export function earthMarsFrame(earth, mars, width, height, tanHalfFov) {
  const axis = mars.clone().sub(earth).normalize();
  const normal = NORTH.clone().addScaledVector(axis, -axis.dot(NORTH)).normalize();
  const across = new Vector3().crossVectors(normal, axis);
  const sunSide = -earth.dot(across);
  const marginX = Math.min(width * .23, Math.max(87, width * .12));
  const marginY = Math.min(height * .24, Math.max(79, height * .13));
  const safeWidth = Math.max(1, width - 2 * marginX);
  const safeHeight = Math.max(1, height - 2 * marginY);
  const portrait = width < height;
  const shape = portrait ? safeWidth / safeHeight : safeHeight / safeWidth;
  const separation = earth.distanceTo(mars);
  const cosTilt = MathUtils.clamp(separation * shape / Math.max(1, Math.abs(sunSide)), .52, 1);
  normal.multiplyScalar(cosTilt).addScaledVector(across,
    -Math.sign(sunSide) * Math.sqrt(1 - cosTilt ** 2));
  const up = portrait ? axis.negate() : across.crossVectors(normal, axis);
  const rotation = new Quaternion().setFromRotationMatrix(new Matrix4().lookAt(normal, ORIGIN, up));
  const inverse = rotation.clone().invert();
  const points = [earth, mars, ORIGIN].map((point) => point.clone().applyQuaternion(inverse));
  const sun = points[2];
  const extent = SUN_RADIUS * 3;
  const x = (Math.min(points[0].x, points[1].x, sun.x - extent)
    + Math.max(points[0].x, points[1].x, sun.x + extent)) / 2;
  const y = (Math.min(points[0].y, points[1].y, sun.y - extent)
    + Math.max(points[0].y, points[1].y, sun.y + extent)) / 2;
  const center = new Vector3(x, y, 0).applyQuaternion(rotation);
  const distance = Math.max(...points.map((point) => {
    const margin = point === sun ? extent : 0;
    return point.z + height / tanHalfFov * Math.max((Math.abs(point.x - x) + margin) / safeWidth,
      (Math.abs(point.y - y) + margin) / safeHeight);
  }));
  return { center, rotation, distance };
}
