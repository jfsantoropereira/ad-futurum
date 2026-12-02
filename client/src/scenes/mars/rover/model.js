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
