import assert from 'node:assert/strict';
import test from 'node:test';
import { CELL_M, createGround, encodeTile } from '../ground.js';
import { planRoute, PROGRAM_LIMITS, stateAt, validateProgram } from './index.js';
import { readFileSync } from 'node:fs';
import { MARS } from '../constants.js';
import { computeDesign } from '../design.js';
import '../v3/compat.js';   // computeDesign and machineModel read adf/1 designs through this
import { MOTOR } from '../materials.js';
import { rangeHeight, rangeLanes } from './range-fixture.js';
import { cuttingForce, digPerformance, driveRates, GROUND, machineModel, rideSpeed, rollingResistance, slopeLimit, stability } from './model.js';

test('segment state is a direct, deterministic evaluation with discrete loads', () => {
  const start = { pos: [0, 0], heading: 0, battery_Wh: 20, soil: [0, 0] };
  const end = { pos: [3, 4], heading: -53, battery_Wh: 18, soil: [0, 0] };
  const nextEnd = { ...end, battery_Wh: 17.9, soil: [0.01, 0.09] };
  const thing = { state: start, current: { kind: 'drive', t0: 1000, t1: 1984, start, end },
    next: { kind: 'dig', t0: 1984, t1: 2316, start: end, end: nextEnd } };
  for (const t of [999, 1000, 1321, 1983, 1984, 2315, 2316, 3000]) {
    const expected = stateAt(thing, t);
    for (let i = 999; i < t; i += 7) stateAt(thing, i);
    assert.deepEqual(stateAt(thing, t), expected);
  }
  assert.equal(stateAt(thing, 2315).load_m3, 0);
  assert.ok(Math.abs(stateAt(thing, 2316).load_kg - 150) < 1e-10);
  assert.equal(stateAt(thing, 2316).activity, 'idle');
  assert.equal(stateAt(thing, 1984).activity, 'dig');
});

function totals(ground, materialAt) {
  const volume = [0, 0];
  for (const tile of ground.tileRefs()) {
    const { tx, tz, cells } = encodeTile(tile);
    for (let i = 0; i < cells.length; i += 3) {
      const idx = cells[i], x = (tx * 32 + idx % 32) * CELL_M, z = (tz * 32 + Math.floor(idx / 32)) * CELL_M;
      const fine = cells[i + 2] - (materialAt(x, z) === 'dust' ? 0.15 : 0);
      volume[0] += fine * CELL_M ** 2;
      volume[1] += (cells[i + 1] - fine) * CELL_M ** 2;
    }
  }
  return volume;
}

test('ground conserves each loose material, round-trips tiles and protects ice and rock', () => {
  const height = (x, z) => 0.02 * x - 0.02 * z;
  const materialAt = (x, z) => z < -1 ? 'ice' : x < -1 ? 'rock' : x < 0 ? 'dust' : 'regolith';
  const ground = createGround(height, materialAt);
  const dig = { kind: 'dig', x: -0.4, z: -0.6, radius: 1.3, depth: 0.28, cap_m3: 0.3 };
  const { soil, volume_m3 } = ground.apply(dig);
  assert.ok(soil.every((v) => v > 0));
  assert.ok(Math.abs(volume_m3 - 0.3) < 1e-12);
  totals(ground, materialAt).forEach((v, i) => assert.ok(Math.abs(v + soil[i]) < 1e-12));
  assert.equal(ground.heightAt(-1.25, 0), height(-1.25, 0));
  assert.equal(ground.heightAt(0, -1.25), height(0, -1.25));
  const snapshot = ground.tileRefs().map(encodeTile);
  const restored = createGround(height, materialAt, snapshot);
  const bite = { kind: 'dump', x: 2, z: 3, soil };
  for (const g of [ground, restored]) g.apply(bite);
  assert.deepEqual(ground.tileRefs().map(encodeTile), restored.tileRefs().map(encodeTile));
  assert.ok(totals(restored, materialAt).every((v) => Math.abs(v) < 1e-12));
  assert.ok(restored.heightAt(2, 3) > height(2, 3));
  assert.equal(restored.materialAt(2, 3), 'dust');
});

test('planner detours keep-outs and has deterministic work limits', () => {
  const flat = () => 0;
  const options = { heightAt: flat, maxGrade: 0.32, keepOuts: [{ x: 4, z: 0, r: 1.75 }],
    allowed: (_x, z) => z >= 0 };
  const from = [0, 0], to = [8, 0];
  const result = planRoute(from, to, options);
  assert.ok(result.path.some((p) => p[1] >= 2));
  assert.deepEqual(planRoute(from, to, options), result);
  assert.deepEqual(planRoute(from, [257, 0], options), { path: null, samples: 0, expansions: 0 });
  const bounded = planRoute([0, 0], [12, 0], {
    heightAt: (x) => x > 8 ? 20 : 0, maxGrade: 0.3, maxExpansions: 16, maxSamples: 90,
  });
  assert.equal(bounded.path, null);
  assert.ok(bounded.expansions <= 16 && bounded.samples <= 90);
});

test('program validation checks all branches and caps nesting, count and repeats', () => {
  const wait = { kind: 'wait', seconds: 1 };
  assert.equal(validateProgram([{ ...wait, seconds: 0.05 }]), 'bad_program');
  assert.equal(validateProgram([{ ...wait, seconds: 0.05 }], { stored: true }), null);
  const repeat = (steps) => [{ kind: 'repeat', times: 2, steps }];
  assert.equal(validateProgram(repeat(repeat(repeat([wait])))), null);
  assert.equal(validateProgram(repeat(repeat(repeat(repeat([wait]))))), 'program_limit');
  assert.equal(validateProgram(Array(PROGRAM_LIMITS.steps + 1).fill(wait)), 'program_limit');
  // A road trip across a base, there and back, with its work at the far end: about a hundred turning points.
  const trip = Array.from({ length: 50 }, (_, i) => ({ kind: 'go_to', pos: [i * 40, i * 7] }));
  assert.equal(validateProgram([{ kind: 'repeat', until: { kind: 'battery_below', fraction: 0 }, steps: [...trip, wait, ...trip.toReversed(), wait] }]), null);
  assert.equal(PROGRAM_LIMITS.steps, 128);
  assert.equal(validateProgram([{ kind: 'repeat', times: 10001, steps: [wait] }]), 'program_limit');
  assert.equal(validateProgram([{ kind: 'if', condition: { kind: 'hopper_full' }, then: [wait], else: [{ kind: 'eval' }] }]), 'bad_program');
  assert.equal(validateProgram([{ kind: 'repeat', times: 1, until: { kind: 'hopper_full' }, steps: [wait] }]), 'bad_program');
  assert.equal(validateProgram([{ kind: 'dig', from: [0, 0], to: [3, 1], height_m: 1, depth_m: 1 }]), 'bad_program');
});

test('the ground port reports changes and spreads loose soil onto rock', () => {
  const ground = createGround(() => 0, (x, z) => Math.abs(x) < 0.1 && Math.abs(z) < 0.1 ? 'regolith' : 'rock');
  const changed = [];
  const release = ground.onChange((...bounds) => changed.push(bounds));
  assert.deepEqual(ground.dig(2, 0, 0.5, 0.1), { volume_m3: 0, material: 'rock', soil: [0, 0] });
  for (let i = 0; i < 10; i++) assert.equal(ground.dump(0.1, 0.1, 0.5), 0);
  assert.equal(changed.length, 10);
  assert.ok(ground.heightAt(0.25, 0) > 0);
  assert.ok(ground.heightAt(0, 0) < 2);
  // Whatever a machine puts down is loose soil, on rock as anywhere.
  assert.equal(ground.materialAt(0.25, 0), 'loose');
  const cut = ground.dig(0.25, 0, 0.6, 2);
  assert.ok(cut.volume_m3 > 0);
  assert.equal(cut.volume_m3, cut.soil[1]);
  assert.ok(ground.heightAt(0.25, 0) >= 0);
  const heights = ground.sampleGrid(0, 0, 3, CELL_M);
  assert.equal(heights[4], Math.fround(ground.heightAt(0, 0)));
  release();
  ground.dump(0, 0, 0.5);
  assert.equal(changed.length, 11);
});

test('a 200 m³ pile and a two-metre pit stay at repose and conserve soil', () => {
  const pile = createGround(() => 0);
  const pit = createGround(() => 0);
  let removed = 0;
  for (let i = 0; i < 400; i++) assert.equal(pile.dump(0, 0, 0.5), 0);
  for (let i = 0; i < 200; i++) {
    removed += pit.apply({ kind: 'dig', x: 0, z: 0, radius: 1.5, depth: 0.35,
      cap_m3: 0.5, target_depth_m: 2 }).volume_m3;
  }
  const limit = Math.tan(34 * Math.PI / 180) + 1e-3;
  for (const ground of [pile, pit]) {
    for (let x = -8; x <= 8; x += CELL_M) for (let z = -8; z <= 8; z += CELL_M) {
      const at = ground.heightAt(x, z);
      assert.ok(Math.abs(ground.heightAt(x + CELL_M, z) - at) <= limit * CELL_M);
      assert.ok(Math.abs(ground.heightAt(x, z + CELL_M) - at) <= limit * CELL_M);
    }
  }
  assert.ok(pile.heightAt(0, 0) < 4.5 && pile.heightAt(5, 0) > 0);
  assert.ok(pit.heightAt(0, 0) < -1.99);
  assert.ok(Math.abs(totals(pile, () => 'regolith')[1] - 200) < 1e-9);
  assert.ok(Math.abs(totals(pit, () => 'regolith')[1] + removed) < 1e-9);
  const offered = 1e5, remainder = pile.dump(20, 20, offered);
  assert.ok(remainder > 0 && remainder < offered);
  assert.ok(Math.abs(totals(pile, () => 'regolith')[1] + remainder - offered - 200) < 1e-9);
});

// ---- Physics from the design ---------------------------------------------
// These tests state what must be true of any honest model. They do not pin a
// number: change a soil constant and they still pass, break the physics and
// they fail.
const season0 = (file) => {
  const design = JSON.parse(readFileSync(new URL('../../content/season0/' + file, import.meta.url), 'utf8'));
  const stats = computeDesign(design);
  return { design, stats, model: machineModel(stats, design) };
};
const fleet = ['pathfinder-rover.json', 'hauler.json', 'excavator.json', 'starter-digger.json', 'starter-buggy.json', 'scout.json', 'grader.json', 'ice-rig.json'].map(season0);
const scaled = (model, factor) => ({ ...model, mass_kg: model.mass_kg * factor });

test('driving: no machine gets more work out than its motors put in, or drives where its wheels cannot hold', () => {
  for (const { model, stats } of fleet) {
    for (const load of [0, model.hopper_kg / 2, model.hopper_kg]) for (const on of ['dust', 'loose', 'regolith', 'rock', 'graded', 'paved']) {
      const rate = driveRates(model, load, on), surface = GROUND[on];
      const weight = (model.mass_kg + load) * MARS.g, limit = slopeLimit(model, load, on);
      for (const grade of [-0.2, -0.05, 0, 0.05, 0.1, 0.2, limit * 0.99]) {
        const { speed_mps, Wh_per_m, slip, rolling, grip } = rate(grade);
        if (!speed_mps) { assert.ok(Math.abs(grade) > limit - 1e-3, stats.name + ' refuses a grade inside its limit'); continue; }
        const normal = weight / Math.hypot(1, grade), force = normal * (rolling + grade);
        // Energy conservation: what the battery gives covers the lift and the rolling loss through the motor.
        assert.ok(Wh_per_m * 3600 >= Math.max(0, force) / MOTOR.efficiency - 1e-6, stats.name + ' energy at grade ' + grade);
        // Power: force times speed never exceeds what the motors deliver.
        assert.ok(Math.max(0, force) * speed_mps <= model.drive_W * MOTOR.efficiency * (1 - slip) + 1e-6, stats.name + ' power');
        // Traction: the thrust asked of the wheels is within what the ground gives: friction on
        // the load, and the soil's cohesion over the contact patches (never more than loose soil's).
        assert.ok(rolling + Math.abs(grade) <= grip + 1e-9, stats.name + ' traction');
        const normalLoad = weight / Math.hypot(1, grade), patches = model.wheels.reduce((sum, w) => sum + w.width * 2 * w.radius, 0);
        assert.ok(grip >= surface.grip && grip <= surface.grip + GROUND.loose.cohesion * patches / normalLoad, stats.name + ' grip on ' + on);
        // Rolling resistance is never below the firm-ground figure, which on loose ground is the browser range's own.
        assert.ok(rolling >= surface.rolling);
        assert.ok(speed_mps <= rideSpeed(model, on) + 1e-12 && slip >= 0 && slip < 1);
      }
      assert.equal(rate(limit + 0.02).speed_mps, 0, stats.name + ' stops above its grade limit');
    }
    // On any natural ground the server is never faster or cheaper than the browser's range: 0.15 rolling, motor-limited speed.
    for (const on of ['dust', 'loose', 'regolith', 'rock', 'ice_cemented']) {
      const flatRate = driveRates(model, 0, on)(0);
      assert.ok(flatRate.rolling >= 0.15, stats.name + ' rolls on ' + on);
      assert.ok(flatRate.speed_mps <= model.drive_W * MOTOR.efficiency / (0.15 * model.mass_kg * MARS.g));
      assert.ok(flatRate.Wh_per_m * 3600 >= 0.15 * model.mass_kg * MARS.g / MOTOR.efficiency);
    }
    // Loose soil has the range's own friction. Nothing drives on the ice.
    assert.ok(GROUND.loose.grip <= 0.6 + 1e-3 && driveRates(model, 0, 'ice')(0).speed_mps === 0);
    // Dust is the softest ground and the weakest: it costs most and holds least.
    assert.ok(driveRates(model, 0, 'dust')(0).Wh_per_m > driveRates(model, 0, 'loose')(0).Wh_per_m);
    assert.ok(slopeLimit(model, 0, 'dust') <= slopeLimit(model, 0, 'loose'));
  }
});

test('driving: load sinks the wheels, so it costs energy and grade; a road gives both back; designs differ', () => {
  const limits = new Set();
  for (const { model, stats } of fleet) {
    const empty = driveRates(model, 0), road = driveRates(model, 0, 'graded');
    limits.add(slopeLimit(model, 0).toFixed(3));
    assert.ok(road(0).rolling < empty(0).rolling && road(0).Wh_per_m < empty(0).Wh_per_m, stats.name + ' road is cheaper');
    assert.ok(road(0).speed_mps > 1.5 * empty(0).speed_mps, stats.name + ' road is clearly faster');
    assert.ok(slopeLimit(model, 0, 'graded') >= slopeLimit(model, 0) - 0.02, stats.name + ' road climbs about as steeply');
    assert.deepEqual(driveRates(model, 0, 'paved')(0), road(0), 'sintered ground drives as a graded road');
    if (!model.hopper_kg) continue;
    const full = driveRates(model, model.hopper_kg);
    assert.ok(full(0).rolling > empty(0).rolling, stats.name + ' sinks deeper loaded');
    assert.ok(full(0).Wh_per_m > empty(0).Wh_per_m * (1 + 0.5 * model.hopper_kg / model.mass_kg), stats.name + ' pays for its load');
    assert.ok(slopeLimit(model, model.hopper_kg) < slopeLimit(model, 0), stats.name + ' climbs less steeply loaded');
    assert.ok(full(0.15).speed_mps <= empty(0.15).speed_mps, stats.name + ' is no faster loaded on a climb');
    // Wider wheels spread the weight.
    const wide = { ...model, wheels: model.wheels.map((w) => ({ ...w, width: w.width * 2 })) };
    assert.ok(driveRates(wide, model.hopper_kg)(0).rolling < full(0).rolling);
    // Weak motors make a slow machine: speed follows power once power is the limit.
    const weak = { ...model, drive_W: model.drive_W / 40 };
    assert.ok(driveRates(weak, model.hopper_kg)(0.1).speed_mps < full(0.1).speed_mps);
  }
  assert.ok(limits.size >= 4, 'grade limits differ by design: ' + [...limits]);
  // Tipping, not traction, limits a short tall machine.
  const { model } = fleet[3];
  const tall = { ...model, com: [model.com[0], model.com[1] * 4, model.com[2]] };
  assert.ok(slopeLimit(tall, 0) < slopeLimit(model, 0) && stability(tall).roll < stability(model).roll);
});

test('digging: the blade gets the pull left after moving the machine, so a light machine takes a thin cut', () => {
  for (const { model, stats } of fleet.filter(({ model }) => model.cutter)) {
    const width = model.cutter.width_m, cut = (m, load = 0, grade = 0, loose = false) => digPerformance(m, load, m.cutter.max_depth_m, width, grade, loose ? 'loose' : 'regolith');
    const flat = cut(model);
    // Force balance: cutting force plus rolling is within the grip of the ground the machine stands on.
    const normal = model.mass_kg * MARS.g, { coefficient: rolling, grip } = rollingResistance(model, normal, GROUND.regolith);
    assert.ok(flat.force_N + rolling * normal <= grip * normal + 1e-6, stats.name + ' pull');
    assert.ok(Math.abs(cuttingForce(width, flat.depth, GROUND.regolith.cohesion) - flat.force_N) < 1e-6);
    // One table: the blade meets the cohesion of the material it cuts, and each material cuts at its own rate.
    assert.equal(flat.cohesion, GROUND.regolith.cohesion);
    assert.equal(cut(model, 0, 0, true).cohesion, GROUND.loose.cohesion);
    assert.ok(digPerformance(model, 0, model.cutter.max_depth_m, width, 0, 'dust').m3PerSecond !== flat.m3PerSecond);
    assert.equal(digPerformance(model, 0, 0.1, width, 0, 'ice_cemented'), null, 'a blade does not cut ice-cemented ground');
    assert.equal(digPerformance(model, 0, 0.1, width, 0, 'paved'), null);
    // Energy: at least the work of the cut and of moving the machine, per cubic metre.
    const section = 2 / 3 * width * flat.depth;
    assert.ok(flat.Wh_per_m3 * 3600 >= (flat.force_N + rolling * normal) / section / MOTOR.efficiency);
    assert.ok(Math.abs(flat.m3PerSecond - section * flat.speed_mps) < 1e-12);
    assert.ok(flat.speed_mps <= rideSpeed(model), stats.name + ' cuts no faster than it rides');
    // Half the machine, half the grip: a thinner cut and less soil per second.
    const light = cut(scaled(model, 0.5)), heavy = cut(scaled(model, 2));
    assert.ok(light.depth < flat.depth && light.m3PerSecond < flat.m3PerSecond, stats.name + ' lighter digs less');
    assert.ok(heavy.depth >= flat.depth);
    // Loose soil cuts deeper than undisturbed ground; uphill takes pull away, downhill gives it.
    assert.ok(cut(model, 0, 0, true).depth > flat.depth);
    assert.ok(cut(model, 0, 0.1).depth < flat.depth && cut(model, 0, -0.1).depth >= flat.depth);
    // A starved drive makes a slow cut, limited by power.
    const weak = cut({ ...model, drive_W: model.drive_W / 40 });
    assert.ok(weak.limit === 'power' && weak.speed_mps < flat.speed_mps);
    assert.equal(digPerformance(model, 0, 0.1, width, 0, 'rock'), null);
  }
});

test('on the pinned range course no machine is faster or cheaper than the browser’s rigid-body model allows', () => {
  // The range: rigid ground, 0.15 rolling resistance, 0.6 grip, speed limited only by motor power (and 20 m/s).
  for (const { model, stats } of fleet) for (const load of [0, model.hopper_kg]) {
    const rate = driveRates(model, load), weight = (model.mass_kg + load) * MARS.g;
    for (const lane of rangeLanes) {
      let serverS = 0, serverJ = 0, browserS = 0, browserJ = 0, driven = true;
      for (let i = 0; i < 4 && driven; i++) {
        const grade = (lane.centimetres[i + 1] - lane.centimetres[i]) / 400, length = Math.hypot(4, 4 * grade);
        assert.equal(rangeHeight(4 * i + 2, lane.z), (lane.centimetres[i] + lane.centimetres[i + 1]) / 200);
        const { speed_mps, Wh_per_m } = rate(grade);
        if (!speed_mps) { driven = false; break; }
        const force = weight / Math.hypot(1, grade) * Math.max(0, 0.15 + grade);
        serverS += length / speed_mps;
        serverJ += Wh_per_m * 3600 * length;
        browserS += length / Math.min(20, model.drive_W * MOTOR.efficiency / Math.max(force, 1e-9));
        browserJ += force * length / MOTOR.efficiency;
      }
      if (!driven) continue;
      assert.ok(serverS >= browserS, `${stats.name} with ${load} kg on lane z=${lane.z}: ${serverS} s against ${browserS}`);
      assert.ok(serverJ >= browserJ, `${stats.name} with ${load} kg on lane z=${lane.z}: ${serverJ} J against ${browserJ}`);
    }
    // Every machine drives the flat lane and the gentle climb, loaded or not.
    assert.ok(rate(0).speed_mps > 0 && rate(0.1).speed_mps > 0, stats.name);
  }
});
