import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { computeDesign } from '../../shared/design.js';
import { MOTOR } from '../../shared/materials.js';
import {
  driveForce, electricalWork, soilCuttingForce, soilDensity, solarPower, updateCharge,
} from '../../client/src/scenes/mars/rover/model.js';

const pathfinder = JSON.parse(readFileSync(new URL('../../server/test/fixtures/adf0/pathfinder-rover.json', import.meta.url)));

test('regolith cutting force agrees with the design estimate', () => {
  const { dig } = computeDesign(pathfinder).perf;
  const width = dig.width_m;
  const depth = dig.usable_depth_m;
  assert.ok(Math.abs(soilCuttingForce(width, depth, 'regolith') - dig.force_N) < 1e-8);
  assert.equal(soilCuttingForce(width, 0, 'regolith'), 0);
  assert.equal(soilCuttingForce(width, -depth, 'regolith'), 0);
  assert.ok(soilCuttingForce(width, depth / 2, 'regolith') < dig.force_N / 2);
  assert.ok(soilCuttingForce(width, depth, 'ice') < dig.force_N);
  assert.equal(soilDensity('ice'), 920);
  assert.equal(soilDensity('dust'), 1500);
});

test('motors are power limited at speed and force limited at launch', () => {
  assert.equal(driveForce(1, 100, 3, 0.5), 30);
  assert.equal(driveForce(-0.5, 100, 3, 0.5), -15);
  assert.equal(driveForce(1, 100, 0, 0.5), 180);
  assert.equal(electricalWork(30, 6), 200);
  assert.equal(electricalWork(-30, -6), 200);
  assert.equal(electricalWork(-30, 6), 0);
  assert.equal(electricalWork(30, 0), 0);
});

test('charge integrates drive work, scoop draw and daylight without overflow', () => {
  const initial = 3600;
  const drive = electricalWork(90, 4);
  const scoop = 800 * 2;
  const sunlight = solarPower(180, 30) * 2;
  assert.ok(Math.abs(updateCharge(initial, initial, drive + scoop, sunlight)
    - (initial - 360 / MOTOR.efficiency - scoop + 180)) < 1e-8);
  assert.equal(solarPower(180, -10), 0);
  assert.equal(solarPower(180, 0), 0);
  assert.equal(solarPower(180, 90), 180);
  assert.equal(updateCharge(50, initial, 60, 0), 0);
  assert.equal(updateCharge(4e-7, initial, 1e-9, 0), 0);
  assert.equal(updateCharge(0, initial, 0, 2e-7), 2e-7);
  assert.equal(updateCharge(initial, initial, 0, 100), initial);
  assert.equal(updateCharge(0, 0, 0, 100), 0);
});
