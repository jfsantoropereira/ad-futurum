// How the rovers drive by hand on level ground: they turn when steered (front and
// rear steering included), a machine with no steered wheels turns on its tracks
// and spins on the spot, the other way on the stick brakes and then backs up, and
// the stability control can be switched off and on.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as THREE from 'three';
import { computeDesign, expandParts } from '../../shared/design.js';
import { skidCommand, steerLayout, wheelSteerAngle } from '../../client/src/scenes/mars/rover/model.js';
import { createSimulation, initPhysics, makeEquipment, prepareParts, STEP } from '../../client/src/scenes/mars/rover/physics.js';

const load = (file) => JSON.parse(readFileSync(new URL(`../../server/test/fixtures/adf0/${file}.json`, import.meta.url)));
const flat = { heightAt: () => 0, materialAt: () => 'regolith', sampleGrid: (_x, _z, _n, _c, out) => out.fill(0), onChange: () => () => {} };
const skid = (design) => ({ ...design, parts: design.parts.map((p) => (p.type === 'wheel' ? { ...p, steer: false } : p)) });

function range(design, assist = true, terrain = flat) {
  const stats = computeDesign(design);
  assert.ok(stats.ok, stats.errors?.join(', '));
  const specs = prepareParts(expandParts(design), stats), equipment = makeEquipment(specs, stats);
  const pose = { position: new THREE.Vector3(0, terrain.heightAt(0, 0) - stats.bbox.min[1] + 0.012, 0), rotation: new THREE.Quaternion(),
    linear: new THREE.Vector3(), angular: new THREE.Vector3() };
  const sim = createSimulation({ specs, stats, terrain, equipment, pose, assist });
  const nose = new THREE.Vector3();
  let yaw = 0, last = 0;
  const r = {
    sim, pose, equipment,
    get v() { return pose.linear.dot(nose.set(1, 0, 0).applyQuaternion(pose.rotation)); },
    get turned() { return yaw; },
    run(seconds, input) {
      for (let n = Math.round(seconds / STEP); n > 0; n--) {
        sim.step({ dig: false, budgetW: stats.perf.battery_max_W, ...input });
        sim.sync(pose);
        nose.set(1, 0, 0).applyQuaternion(pose.rotation);
        const now = Math.atan2(-nose.z, nose.x);
        yaw += Math.atan2(Math.sin(now - last), Math.cos(now - last));
        last = now;
      }
    },
  };
  return r;
}

test('steering geometry: one turn centre, the inner wheel turned more, rear steering the other way', () => {
  const layout = steerLayout([{ x: 2, z: -1, steer: true }, { x: 2, z: 1, steer: true }, { x: 0, z: -1 }, { x: 0, z: 1 },
    { x: -2, z: -1, steer: true }, { x: -2, z: 1, steer: true }]);
  assert.equal(layout.pivot, 0);
  assert.equal(layout.lever, 2);
  const k = 0.25;      // a right turn
  const [fl, fr, rl, rr] = [[2, -1], [2, 1], [-2, -1], [-2, 1]].map(([x, z]) => wheelSteerAngle(k, x, z, layout));
  assert.ok(fl < 0 && fr < 0, 'front wheels turn right');
  assert.ok(rl > 0 && rr > 0, 'rear wheels turn the other way');
  assert.ok(Math.abs(fr) > Math.abs(fl), 'the inner (right) wheel turns more');
  // Tracks: full stick and no throttle spins it on the spot; reverse turns as a car backing up does.
  assert.equal(skidCommand(0, 1, 1), -skidCommand(0, 1, -1));
  assert.ok(skidCommand(1, 1, -1) === 1 && skidCommand(1, 1, 1) < 0, 'a hard right at speed brakes the right side');
  assert.ok(skidCommand(-1, 1, 1) > skidCommand(-1, 1, -1), 'backing up, the left side runs back harder');
});

for (const file of ['starter-buggy', 'pathfinder-rover', 'carrier', 'handler']) {
  test(`${file} turns when steered, brakes on the other way, then backs up`, async (t) => {
    await initPhysics();
    const r = range(load(file));
    t.after(() => r.sim.dispose());
    r.run(5, { throttle: 1, steer: 0 });
    const cruise = r.v;
    assert.ok(cruise > 3, `${file}: ${cruise} m/s after 5 s`);
    // From walking pace: at speed, Mars grip and not the steering is what limits a turn.
    for (let i = 0; i < 10 / STEP && r.v > 2.5; i++) r.run(STEP, { throttle: 0, steer: 0 });
    const before = r.turned;
    r.run(3, { throttle: 0.5, steer: 1 });
    const rate = (before - r.turned) / 3 * 180 / Math.PI;
    // (Front and rear steering once turned both ends the same way: it went sideways, not round.)
    assert.ok(rate > 15, `${file}: ${rate.toFixed(1)} deg/s to the right`);
    r.run(2, { throttle: 1, steer: 0 });
    let stopped = NaN;
    for (let i = 1; i <= 8 / STEP && Number.isNaN(stopped); i++) { r.run(STEP, { throttle: -1, steer: 0 }); if (r.v < 0.05) stopped = i * STEP; }
    assert.ok(stopped < 5, `${file}: stopped in ${stopped} s`);
    r.run(3, { throttle: -1, steer: 0 });
    assert.ok(r.v < -1, `${file}: backing at ${r.v} m/s`);
    t.diagnostic(`${file}: ${cruise.toFixed(2)} m/s in 5 s, ${rate.toFixed(0)} deg/s at full lock, stopped in ${stopped.toFixed(2)} s, ${r.v.toFixed(2)} m/s back`);
  });
}

test('a machine with no steered wheels spins on the spot and turns on its tracks', async (t) => {
  await initPhysics();
  const r = range(skid(load('pathfinder-rover')));
  t.after(() => r.sim.dispose());
  r.run(3, { throttle: 0, steer: 1 });
  const spin = r.turned;
  assert.ok(spin < -1, `turned ${spin} rad on the spot`);
  assert.ok(r.pose.position.length() < 1, `wandered ${r.pose.position.length()} m`);
  r.run(4, { throttle: 1, steer: 0 });
  const heading = r.turned;
  r.run(3, { throttle: 1, steer: -1 });
  assert.ok(r.turned - heading > 0.5, `turned ${r.turned - heading} rad left while driving`);
  assert.ok(r.v > 0.2, `still going forward at ${r.v} m/s`);
});

test('a machine with no steered wheels holds solidly on a 20% slope with hands off', async (t) => {
  await initPhysics();
  const grade = 0.20;
  const slope = {
    heightAt: (x) => x * grade,
    materialAt: () => 'regolith',
    sampleGrid: (cx, cz, n, cell, out) => {
      const half = ((n - 1) * cell) / 2;
      for (let iz = 0; iz < n; iz++) {
        for (let ix = 0; ix < n; ix++) out[iz * n + ix] = (cx - half + ix * cell) * grade;
      }
      return out;
    },
    onChange: () => () => {},
  };
  for (const assist of [true, false]) {
    const r = range(skid(load('pathfinder-rover')), assist, slope);
    t.after(() => r.sim.dispose());
    r.run(20, { throttle: 0, steer: 0 });
    const drift = Math.hypot(r.pose.position.x, r.pose.position.z);
    assert.ok(drift < 0.2, `skid-steer (assist=${assist}) drifted ${drift.toFixed(3)} m on 20% slope`);
  }
});

test('the stability control can be switched off and on while driving', async (t) => {
  await initPhysics();
  const r = range(load('starter-buggy'));
  t.after(() => r.sim.dispose());
  assert.equal(r.sim.assistOn, true);
  r.run(1, { throttle: 1, steer: 0 });
  assert.ok(r.sim.assist);
  r.sim.setAssist(false);
  assert.equal(r.sim.assistOn, false);
  assert.equal(r.sim.assist, null);
  r.run(3, { throttle: 1, steer: 0 });
  assert.ok(r.v > 3);
  r.sim.setAssist(true);
  r.run(1, { throttle: 1, steer: 0 });
  assert.ok(r.sim.assist?.reason);
  // Wheels turn while it rolls, and the steered ones show their angle.
  assert.ok(r.equipment.wheels.every((w) => Math.abs(w.omega) > 1));
  r.run(1, { throttle: 0.5, steer: 1 });
  assert.ok(r.equipment.wheels.some((w) => Math.abs(w.steer) > 0.02));
});
