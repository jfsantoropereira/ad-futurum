import { MARS } from '../../../../../shared/constants.js';
import { MOTOR } from '../../../../../shared/materials.js';

export const ROLLING_RESISTANCE = 0.15;
export const MAX_DRIVE_SPEED = 20;
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function soilDensity(material) {
  return material === 'ice' ? 920 : MARS.regolith_density;
}

export function soilCuttingForce(width, depth, material) {
  const d = Math.max(0, depth);
  return width * (3 * soilDensity(material) * MARS.g * d * d + 6 * MARS.regolith_cohesion * d);
}

export function driveForce(command, motorW, speed, launchSpeed) {
  return command * motorW * MOTOR.efficiency / Math.max(launchSpeed, Math.abs(speed));
}

export function electricalWork(force, distance) {
  return Math.max(0, force * distance) / MOTOR.efficiency;
}

export function solarPower(noonPowerW, elevation) {
  return noonPowerW * clamp(Math.sin(elevation * Math.PI / 180), 0, 1);
}

export function updateCharge(chargeJ, capacityJ, spentJ, generatedJ) {
  const remainingJ = chargeJ - spentJ;
  // A power-limited final step can leave a vanishing fraction of a joule.
  const usableJ = spentJ > 0 && remainingJ < 1e-6 ? 0 : remainingJ;
  return clamp(usableJ + generatedJ, 0, capacityJ);
}

export const MAX_STEER = 0.55;     // rad: the farthest steered wheel from the turn's axle, at full lock

/**
 * Where a rover turns about, along its length, and the lever its steering works on.
 * The axle that does not steer is the turn's axle (the middle of several); with every
 * wheel steered it is the middle of the wheelbase, and the rear wheels steer the other
 * way to the front. wheels: [{ x, z, steer }], design frame.
 */
export function steerLayout(wheels) {
  const fixed = wheels.filter((w) => !w.steer), steered = wheels.filter((w) => w.steer);
  const xs = (fixed.length ? fixed : wheels).map((w) => w.x);
  const pivot = xs.length ? (Math.min(...xs) + Math.max(...xs)) / 2 : 0;
  const lever = Math.max(0.3, ...steered.map((w) => Math.abs(w.x - pivot)));
  const center = wheels.length ? wheels.reduce((sum, w) => sum + w.z, 0) / wheels.length : 0;
  return { pivot, lever, center, steerable: steered.length > 0 };
}

/** Curvature asked for (1/m, + to the right) by a steering input of -1..1. */
export const steerCurvature = (steer, lever) => Math.sign(steer) * Math.tan(MAX_STEER * Math.min(1, Math.abs(steer))) / lever;

/**
 * The angle a steered wheel at (x, z) takes for a curvature: each wheel square to
 * the line from the turn's centre (Ackermann), so the inner wheel turns more and a
 * wheel behind the turn's axle turns the other way. Positive turns the wheel left.
 */
export function wheelSteerAngle(curvature, x, z, layout) {
  if (!curvature) return 0;
  const along = x - layout.pivot, across = z - layout.center;
  return clamp(-Math.atan2(curvature * along, Math.max(0.15, 1 - curvature * across)), -0.8, 0.8);
}

/**
 * Track commands for a machine that turns by driving its two sides at different
 * speeds (no steered wheels). Full steer with no throttle spins it on the spot;
 * with throttle the inner side slows, and in a hard turn goes past zero, which
 * brakes it (physics.js: a wheel asked against the way it rolls is braked).
 * In reverse it turns as a car backing up does: steering right swings the nose left.
 * side: +1 right, -1 left.
 */
export function skidCommand(throttle, steer, side) {
  const turn = steer * Math.max(Math.abs(throttle), 0.65) * (throttle < -0.05 ? -1 : 1);
  return clamp(throttle - side * 1.3 * turn, -1, 1);
}
