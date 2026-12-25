import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as THREE from 'three';
import { computeDesign, expandParts } from '../../shared/design.js';
import { makeFlight } from '../../client/src/scenes/mars/rover/flight.js';
import { updateCharge } from '../../client/src/scenes/mars/rover/model.js';
import { createSimulation, initPhysics, makeEquipment, prepareParts, STEP } from '../../client/src/scenes/mars/rover/physics.js';

const load = (file) => JSON.parse(readFileSync(new URL(`../../server/test/fixtures/adf0/${file}.json`, import.meta.url)));

function range(design, charge = 1) {
  const stats = computeDesign(design);
  const specs = prepareParts(expandParts(design), stats);
  const equipment = makeEquipment(specs, stats);
  const terrain = {
    heightAt: () => 0, materialAt: () => 'regolith',
    sampleGrid: (_x, _z, _n, _cell, out) => out, onChange: () => () => {},
  };
  const pose = {
    position: new THREE.Vector3(0, -stats.bbox.min[1] + 0.012, 0),
    rotation: new THREE.Quaternion(), linear: new THREE.Vector3(), angular: new THREE.Vector3(),
  };
  const flight = makeFlight(specs, stats, pose);
  const sim = createSimulation({ specs, stats, terrain, equipment, pose, flight });
  const capacityJ = stats.perf.battery_Wh * 3600;
  let chargeJ = capacityJ * charge;
  let elapsed = 0;
  let powerW = 0;
  function step({ lift = 0, throttle = 0, steer = 0, solarW = 0 } = {}) {
    const budgetW = Math.min(stats.perf.battery_max_W, chargeJ / STEP);
    const spent = sim.step({ lift, throttle, steer, budgetW });
    chargeJ = updateCharge(chargeJ, capacityJ, spent, 0);
    if (spent > 0 && chargeJ === 0) flight.cutPower();
    chargeJ = Math.min(capacityJ, chargeJ + solarW * STEP);
    elapsed += STEP;
    powerW = spent / STEP;
    sim.sync(pose);
  }
  return {
    stats, flight, pose, step, dispose: () => sim.dispose(),
    run(seconds, input) { for (let n = Math.round(seconds / STEP); n > 0; n--) step(input); },
    get altitude() { return flight.altitude(pose, terrain); },
    get chargeJ() { return chargeJ; },
    get powerW() { return powerW; },
    get elapsed() { return elapsed; },
  };
}

for (const file of ['aircraft', 'starter-flyer']) {
  test(`${file} takes off, hovers at the design's power, and falls after depletion`, async (t) => {
    await initPhysics();
    // A quarter of the battery: hover power does not change with charge, so it flies a quarter as long.
    const charge = 0.25, craft = range(load(file), charge);
    t.after(craft.dispose);
    const perf = craft.stats.perf, hover_minutes = perf.hover_minutes * charge;
    assert.equal(perf.can_fly, true);
    craft.run(1);
    const launch = craft.elapsed;
    craft.run(3, { lift: 1 });
    assert.ok(craft.altitude > 1, `takeoff altitude ${craft.altitude} m`);
    craft.run(8);
    const altitude = craft.altitude;
    const before = craft.chargeJ;
    craft.run(2);
    assert.ok(Math.abs(craft.altitude - altitude) < 0.05);
    const measuredPower = (before - craft.chargeJ) / 2;
    assert.ok(Math.abs(measuredPower / perf.hover_power_W - 1) < 0.02);

    const end = launch + hover_minutes * 60 * 1.15;
    while (craft.chargeJ > 0 && craft.elapsed < end) craft.step();
    assert.equal(craft.chargeJ, 0);
    const measuredTime = (craft.elapsed - launch) / 60;
    assert.ok(Math.abs(measuredTime / hover_minutes - 1) < 0.15);
    t.diagnostic(`${craft.stats.name} ${measuredPower.toFixed(2)} / ${perf.hover_power_W.toFixed(2)} W, ${measuredTime.toFixed(4)} / ${hover_minutes.toFixed(4)} min (measured / predicted)`);

    const spins = craft.flight.rotors.map(({ spin }) => spin);
    craft.run(0.5, { solarW: 20 });
    assert.ok(craft.chargeJ > 0);
    assert.equal(craft.powerW, 0);
    assert.deepEqual(craft.flight.rotors.map(({ spin }) => spin), spins);
    assert.ok(craft.altitude < altitude - 0.2);
    craft.run(4, { solarW: 20 });
    assert.equal(craft.flight.engaged, false);
    assert.ok(craft.altitude < 0.15);
  });
}

test('a rotor design rejected by the shared model can spool up on the ground', async (t) => {
  await initPhysics();
  const design = load('aircraft');
  design.parts.push({ type: 'box', material: 'steel', size: [0.25, 0.25, 0.25], pos: [0, 0.18, 0] });
  const craft = range(design);
  t.after(craft.dispose);
  assert.equal(craft.stats.perf.can_fly, false);
  craft.run(1);
  craft.run(3, { lift: 1 });
  assert.ok(craft.powerW > 0);
  assert.ok(craft.flight.liftFraction > 0);
  assert.ok(craft.flight.rotors.every(({ spin }) => spin !== 0));
  assert.ok(craft.altitude < 0.06);
  assert.equal(craft.flight.engaged, false);
});

test('a wheeled aircraft drives, flies, then lands and drives again', async (t) => {
  await initPhysics();
  const design = load('starter-flyer');
  design.parts.push({
    type: 'wheel', radius: 0.11, width: 0.036, motor_w: 40,
    pos: [0.41, 0.082, 0.33], mirror: 'xz',
  });
  const craft = range(design);
  t.after(craft.dispose);
  assert.equal(craft.stats.perf.can_fly, true);
  craft.run(1);
  craft.run(2, { throttle: 1 });
  assert.ok(craft.pose.position.x > 0.5);
  assert.equal(craft.flight.engaged, false);
  assert.equal(craft.flight.liftFraction, 0);
  const airborneX = craft.pose.position.x;
  craft.run(3, { lift: 1, throttle: 1 });
  assert.ok(craft.altitude > 1);
  assert.ok(craft.pose.position.x > airborneX + 2);
  craft.run(3);
  craft.run(7, { lift: -1 });
  assert.equal(craft.flight.engaged, false);
  const landedX = craft.pose.position.x;
  craft.run(2, { throttle: 1 });
  assert.ok(craft.pose.position.x > landedX + 0.5);
});
