import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { MARS } from '../../shared/constants.js';
import { computeDesign, computePart } from '../../shared/design.js';
import { MOTOR } from '../../shared/materials.js';
import { driveRates, digPerformance, machineModel } from '../../shared/sim/model.js';
import { validateIncomingDesign } from '../design-input.js';
import { designContent } from '../input.js';
import { makeGame } from '../game.js';
import { openStore } from '../storage.js';

// Playtester 12's submissions and playtester 4's Ox Digger submissions.
const dense = { format: "adf/0", name: "Z Dense 40", parts: [
  {"type":"battery","chem":"nmc","size":[1,1,1],"array":{"count":[10,4,1],"step":[0,0,0]}},
] };

const weak = { format: "adf/0", name: "M1 weakchassis", parts: [
  {"type":"computer","size":[0.2,0.1,0.2],"pos":[0,3,0]},
  {"type":"starlink","pos":[0,3.1,0]},
  {"type":"battery","chem":"nmc","size":[1,1,1],"array":{"count":[1,10,1],"step":[0,1,0]},"pos":[0,1.2,0]},
  {"type":"cylinder","material":"aluminum","radius":0.5,"height":100,"shell":0.001,"open":true,"pos":[0,60,0]},
  {"type":"wheel","radius":0.05,"width":0.002,"motor_w":20000,"pos":[0,0.05,0.5],"mirror":"z"},
] };

const megawatt = { format: "adf/0", name: "E2 bigmotor", parts: [
  {"type":"computer","size":[0.2,0.1,0.2],"pos":[0,0.8,0]},
  {"type":"starlink","pos":[0,0.95,0]},
  {"type":"battery","chem":"lfp","size":[0.5,0.2,0.5],"pos":[0,0.5,0]},
  {"type":"wheel","radius":0.4,"width":0.3,"motor_w":1000000,"pos":[0,0.4,0.5],"mirror":"z"},
] };

const rover = { format: "adf/0", name: "R1 p500", kind: "vehicle", parts: [
  {"type":"box","material":"aluminum","size":[3,0.3,1.6],"shell":0.003,"pos":[0,0.6,0]},
  {"type":"battery","chem":"nmc","size":[1,0.2,1],"pos":[0,0.6,0]},
  {"type":"computer","size":[0.2,0.1,0.2],"pos":[1,0.8,0]},
  {"type":"starlink","pos":[1,0.95,0.3]},
  {"type":"wheel","radius":0.4,"width":0.3,"motor_w":500,"steer":false,"pos":[1,0.4,0.9],"mirror":"z"},
  {"type":"wheel","radius":0.4,"width":0.3,"motor_w":500,"steer":false,"pos":[-1,0.4,0.9],"mirror":"z"},
] };

const shovel = { format: "adf/0", name: "L4", parts: [
  {"type":"computer","size":[0.2,0.1,0.2],"pos":[0,0.8,0]},
  {"type":"starlink","pos":[0,0.95,0]},
  {"type":"battery","chem":"lfp","size":[0.5,0.2,0.5],"pos":[0,0.5,0]},
  {"type":"wheel","radius":0.4,"width":0.3,"motor_w":3000,"pos":[0,0.4,0.9],"mirror":"z"},
  {"type":"scoop","width":4,"depth":2,"motor_w":5000,"pos":[1.2,0.3,0]},
  {"type":"hopper","size":[1,0.5,1],"material":"aluminum","shell":0.002,"pos":[0,1.2,0]},
] };

const shortRotor = { format: "adf/0", name: "I2", parts: [
  {"type":"rotor","radius":2,"blades":4,"chord":0.5,"motor_w":100000},
] };

const largeRotor = { format: "adf/0", name: "I25", parts: [
  {"type":"rotor","radius":25,"blades":4,"chord":0.5,"motor_w":100000},
] };

const flyer = { format: "adf/0", name: "G3", parts: [
  {"type":"computer","size":[0.2,0.1,0.2],"pos":[0,0.8,0]},
  {"type":"starlink","pos":[0,0.95,0]},
  {"type":"battery","chem":"nmc","size":[0.4,0.1,0.4],"pos":[0,0.5,0]},
  {"type":"rotor","radius":15,"blades":8,"chord":0.05,"motor_w":15000,"pos":[0,2,0]},
] };

const stubby = { format: "adf/0", name: "J1 stubby", parts: [
  {"type":"rotor","radius":0.5,"blades":8,"chord":4,"motor_w":100000},
] };

const oxBad = { format: "adf/0", kind: "vehicle", name: "Ox Digger", parts: [
  {"type":"box","material":"steel","shell":0.012,"size":[4.4,0.3,2],"pos":[0,1,0],"color":"#d9cfb8"},
  {"type":"wheel","radius":0.6,"width":0.45,"motor_w":4000,"steer":true,"pos":[1.5,0.9,1.25],"mirror":"z"},
  {"type":"wheel","radius":0.6,"width":0.45,"motor_w":4000,"pos":[0,0.6,1.25],"mirror":"z"},
  {"type":"wheel","radius":0.6,"width":0.45,"motor_w":4000,"steer":true,"pos":[-1.5,0.6,1.25],"mirror":"z"},
  {"type":"scoop","width":2,"depth":0.2,"motor_w":6000,"material":"steel","pos":[2.6,1.8,0]},
  {"type":"hopper","size":[2.2,1,2],"material":"aluminum","shell":0.005,"pos":[-0.8,1.65,0],"color":"#e8a33d"},
  {"type":"battery","chem":"lfp","size":[0.9,0.3,1.4],"pos":[1.3,1.3,0],"color":"#2b2d31"},
  {"type":"computer","size":[0.3,0.2,0.5],"pos":[1.8,1.25,0]},
  {"type":"solar_panel","size":[1.4,1.6],"tech":"triple_junction","pos":[1.2,1.6,0]},
  {"type":"cylinder","material":"cfrp","radius":0.03,"height":1,"pos":[0.4,1.65,-0.8]},
  {"type":"starlink","pos":[0.4,2.2,-0.8]},
  {"type":"box","material":"steel","size":[0.8,0.08,0.08],"rot":[0,0,-30],"pos":[2.1,0.7,0.9],"mirror":"z","color":"#ff7a45"},
  {"type":"box","material":"steel","size":[1,1,1],"pos":[0,1,0]},
] };

const oxBuried = { format: "adf/0", kind: "vehicle", name: "Ox Digger", parts: [
  {"type":"box","material":"steel","shell":0.012,"size":[4.4,0.3,2],"pos":[0,1,0],"color":"#d9cfb8"},
  {"type":"wheel","radius":0.6,"width":0.45,"motor_w":3000,"steer":true,"pos":[1.5,0.6,1.25],"mirror":"z"},
  {"type":"wheel","radius":0.6,"width":0.45,"motor_w":3000,"pos":[0,0.6,1.25],"mirror":"z"},
  {"type":"wheel","radius":0.6,"width":0.45,"motor_w":3000,"steer":true,"pos":[-1.5,0.6,1.25],"mirror":"z"},
  {"type":"scoop","width":2,"depth":0.3,"motor_w":6000,"material":"steel","pos":[2.6,0.35,0]},
  {"type":"hopper","size":[2.2,1,2],"material":"aluminum","shell":0.005,"pos":[-0.8,1.65,0],"color":"#e8a33d"},
  {"type":"battery","chem":"lfp","size":[0.9,0.3,1.4],"pos":[1.3,1.3,0],"color":"#2b2d31"},
  {"type":"computer","size":[0.3,0.2,0.5],"pos":[1.8,1.25,0]},
  {"type":"solar_panel","size":[1.4,1.6],"tech":"triple_junction","pos":[1.2,1.6,0]},
  {"type":"cylinder","material":"cfrp","radius":0.03,"height":1,"pos":[0.4,1.65,-0.8],"stowed":{"rot":[90,0,0],"pos":[0.4,1.2,0.3]}},
  {"type":"starlink","pos":[0.4,2.2,-0.8],"stowed":{"pos":[0.65,1.22,-0.7],"rot":[0,90,0]}},
  {"type":"box","material":"steel","size":[0.8,0.08,0.08],"rot":[0,0,-30],"pos":[2.1,0.7,0.9],"mirror":"z","color":"#ff7a45"},
  {"type":"light","radius":0.08,"power_w":40,"pos":[2.25,1,0.7],"mirror":"z"},
] };

const ox = { format: "adf/0", kind: "vehicle", name: "Ox Digger", parts: [
  {"type":"box","material":"steel","shell":0.012,"size":[4.4,0.3,2.2],"pos":[0,1.05,0],"color":"#d9cfb8"},
  {"type":"wheel","radius":0.65,"width":0.45,"motor_w":3000,"steer":true,"pos":[1.5,0.65,1.4],"mirror":"z"},
  {"type":"wheel","radius":0.65,"width":0.45,"motor_w":3000,"pos":[0,0.65,1.4],"mirror":"z"},
  {"type":"wheel","radius":0.65,"width":0.45,"motor_w":3000,"steer":true,"pos":[-1.5,0.65,1.4],"mirror":"z"},
  {"type":"scoop","width":2,"depth":0.3,"motor_w":6000,"material":"steel","pos":[2.6,0.45,0]},
  {"type":"hopper","size":[2,0.9,1.9],"material":"steel","shell":0.006,"pos":[-0.9,1.65,0],"color":"#e8a33d"},
  {"type":"battery","chem":"lfp","size":[0.7,0.3,1.4],"pos":[1.4,1.35,0],"color":"#2b2d31"},
  {"type":"computer","size":[0.3,0.2,0.5],"pos":[1.8,1.25,0]},
  {"type":"solar_panel","size":[1.6,1.8],"tech":"triple_junction","pos":[1.3,1.65,0]},
  {"type":"cylinder","material":"cfrp","radius":0.03,"height":1,"pos":[0.4,1.65,-0.8],"stowed":{"rot":[90,0,0],"pos":[0.4,1.25,0.3]}},
  {"type":"starlink","pos":[0.4,2.2,-0.8],"stowed":{"pos":[0.65,1.27,-0.7],"rot":[0,90,0]}},
  {"type":"box","material":"steel","size":[0.8,0.08,0.08],"rot":[0,0,-30],"pos":[2.1,0.7,1],"mirror":"z","color":"#ff7a45"},
  {"type":"light","radius":0.08,"power_w":40,"pos":[2.25,1,0.7],"mirror":"z"},
] };

const box = { type: 'box', material: 'steel', size: [1, 1, 1], pos: [0, 0.5, 0] };
const assembly = (...parts) => ({ name: 'Test assembly', parts });
const valid = (design) => {
  const stats = computeDesign(design);
  assert.equal(stats.ok, true, stats.errors.join('\n'));
  return stats;
};
const near = (a, b, epsilon = 1e-9) => assert.ok(Math.abs(a - b) <= epsilon, `${a} differs from ${b}`);

test('coincident copies are refused across part types, arrays and equivalent rotations', () => {
  for (const design of [
    dense, assembly(box, box), assembly(box, { ...box, rot: [0, 90, 0] }),
    assembly(box, { type: 'battery', chem: 'nmc', size: box.size, pos: box.pos }),
    assembly({ type: 'solar_panel', size: [1, 2], array: { count: [2, 1, 1], step: [0, 0, 0] } }),
  ]) {
    const stats = computeDesign(design);
    assert.equal(stats.ok, false);
    assert.match(stats.errors[0], /coincide.*Move or remove/);
  }
});

test('stowed and deployed bounds cannot hide material volume', () => {
  const battery = dense.parts[0];
  const overlap = { ...battery, array: { count: [2, 1, 1], step: [0.99, 0, 0] } };
  assert.match(computeDesign(assembly(overlap)).errors[0], /box encloses .* m³ but the parts occupy 2\.000 m³/);
  const touching = { ...overlap, array: { ...overlap.array, step: [1, 0, 0] } };
  const stats = valid(assembly(touching));
  assert.deepEqual(stats.bbox.size, [2, 1, 1]);
  assert.equal(stats.solid_volume_m3, 2);
  assert.equal(stats.mass_kg, 4400);
  assert.equal(stats.perf.battery_Wh, 792000);

  // These envelopes overlap no more after folding, yet their new enclosing
  // box cannot carry the same two occupied volumes.
  const base = { ...box, size: [1, 1, 1], pos: [0, 0.5, 0] };
  const offset = { ...base, pos: [0.8, 0.5, 0.8], stowed: { pos: [0.8, 0.5, 0] } };
  assert.match(computeDesign(assembly(base, offset)).errors[0], /^Stowed box encloses/);
  assert.ok(valid(assembly({ ...box, shell: 0.005 }, { ...box, size: [0.9, 0.9, 0.9] })).ok);
});

test('suspended and deeply buried assemblies, missing mounts, and impossible shells name their fixes', () => {
  assert.match(valid(assembly({ ...box, pos: [0, 50, 0] })).warnings.join('\n'), /49\.50 m above y=0/);
  assert.match(valid(assembly({ ...box, pos: [0, -5, 0] })).warnings.join('\n'), /5\.50 m below y=0/);
  assert.match(valid(assembly(box, { ...box, pos: [100, 0.5, 0] })).warnings.join('\n'), /parts\[1\].*disconnected/);
  assert.match(computeDesign(assembly({ ...box, shell: 2 })).errors[0], /shell fills the cavity/);
});

test('Ox Digger ballast, raised wheels and high and low scoops receive distinct diagnostics', () => {
  const bad = computeDesign(oxBad);
  assert.equal(bad.ok, false);
  assert.match(bad.errors[0], /parts\[12\].*parts\[0\].*opposing shell walls/);
  assert.match(bad.warnings.join('\n'), /parts\[1\].*0\.30 m above/);
  assert.match(bad.warnings.join('\n'), /parts\[4\].*cannot reach forward ground/);
  const unraked = { ...oxBad, parts: oxBad.parts.slice(0, -1) };
  const { perf } = valid(unraked);
  assert.equal(perf.ground_wheels, 4);
  assert.equal(perf.drive_W, 16000);
  assert.equal(perf.dig.rate_m3_h, 0);
  assert.equal(perf.dig.usable_depth_m, 0);
  // The original packing box dips below y=0, but the parked lip clears it.
  assert.equal(valid(oxBuried).warnings.some((warning) => /parked blade lip/.test(warning)), false);
  const lowered = { ...oxBuried, parts: oxBuried.parts.map((part) => part.type === 'scoop'
    ? { ...part, pos: [part.pos[0], 0.115, part.pos[2]] } : part) };
  assert.match(valid(lowered).warnings.join('\n'), /scoop.*parked blade lip 0\.11 m below/);
});

test('wheel load estimates independently check rim yield and sinkage', () => {
  const wheels = computeDesign(weak);
  assert.equal(wheels.ok, false);
  assert.match(wheels.errors.join('\n'), /42566 N empty.*6624 N/);
  assert.match(wheels.warnings.join('\n'), /sinks to its axle on loose soil even empty .*ground limit 7 N/);
  const thickerRims = { ...weak, parts: weak.parts.flatMap((p) => {
    if (p.type === 'wheel') return { ...p, width: 0.02, material: 'titanium' };
    if (p.type === 'battery') return { ...p, size: [0.2, 0.2, 0.2], array: { ...p.array, step: [0, 0.2, 0] } };
    return p.type === 'cylinder' ? [] : p;
  }) };
  const stats = valid(thickerRims);
  const model = machineModel(stats, thickerRims);
  assert.equal(driveRates(model, 0, 'loose')(0).speed_mps, 0);
  assert.ok(driveRates(model, 0, 'graded')(0).speed_mps > 0);
});

test('drive stats equal the Mars engine on flat loose soil and do not cap roads', () => {
  const stats = valid(megawatt);
  const p = stats.perf;
  assert.equal(p.drive_rated_W, 2e6);
  near(p.drive_W, 52000 - 32 - 335 * 0.59 * 0.38);
  const model = machineModel(stats, megawatt);
  const loose = driveRates(model, 0, 'loose')(0);
  assert.equal(p.drive_W, model.drive_W);
  assert.equal(p.top_speed_mps, loose.speed_mps);
  near(p.top_speed_mps, Math.sqrt(0.64 * MARS.g * 0.4));
  near(p.range_km, p.battery_Wh / loose.Wh_per_m / 1000);
  assert.ok(driveRates(model, 0, 'graded')(0).speed_mps > p.top_speed_mps);
  const weakDrive = { ...rover, parts: rover.parts.map((part) => part.type === 'wheel' ? { ...part, motor_w: 50 } : part) };
  assert.equal(valid(weakDrive).perf.range_km, 0);
  const ordinary = valid(rover);
  assert.ok(ordinary.perf.range_km > 0 && ordinary.perf.top_speed_mps < 1);
});

test('dig force and rate match the engine, including both drive and scoop draw', () => {
  const stats = valid(ox), { perf } = stats;
  near(perf.top_speed_mps, Math.sqrt(0.64 * MARS.g * 0.65));
  const model = machineModel(stats, ox);
  const cut = digPerformance(model, 0, perf.dig.max_depth_m, perf.dig.width_m, 0, 'loose');
  assert.equal(perf.dig.surface, 'loose');
  near(perf.dig.force_N, cut.force_N);
  near(perf.dig.traction_N, cut.pull_N);
  near(perf.dig.rate_m3_h, cut.m3PerSecond * 3600);
  near(perf.dig.Wh_per_m3, cut.Wh_per_m3);
  const lighter = { ...shovel, parts: shovel.parts.map((p) => p.type === 'scoop' ? { ...p, motor_w: 50 } : p) };
  const slow = valid(lighter).perf.dig, fast = valid(shovel).perf.dig;
  assert.equal(slow.rate_m3_h, 0);
  assert.match(valid(lighter).warnings.join('\n'), /cannot dig on flat loose soil/);
  assert.ok(fast.rate_m3_h > 90);
});

test('rotor thrust respects disk power, tip speed, and the battery and mounts', () => {
  for (const design of [shortRotor, largeRotor]) {
    const [p] = design.parts, c = computePart(p);
    const area = Math.PI * p.radius ** 2;
    const maxPowerThrust = Math.cbrt((p.motor_w * MOTOR.efficiency * c.figure_of_merit) ** 2 * 2 * MARS.air_density * area);
    near(c.thrust_power_limit_N, maxPowerThrust);
    near(c.thrust_N, Math.min(maxPowerThrust, p.blades * p.chord * p.radius * 0.12 * MARS.air_density * (0.7 * MARS.speed_of_sound) ** 2));
    assert.equal(valid(design).perf.rotor_thrust_N, 0);
  }
  // With the same blade area, power and disk area set different thrust limits.
  const a = computePart({ ...shortRotor.parts[0], motor_w: 50 });
  const b = computePart({ ...largeRotor.parts[0], chord: 0.04, motor_w: 50 });
  near(a.thrust_blade_limit_N, b.thrust_blade_limit_N);
  assert.ok(b.thrust_N > a.thrust_N);
  assert.match(computeDesign(stubby).errors[0], /leaves no free rotor disk/);
  const stats = valid(flyer);
  assert.equal(stats.perf.can_fly, false);
  assert.equal(stats.perf.hover_minutes, 0);
  assert.match(stats.warnings.join('\n'), /mount each upright rotor hub/);
  const rotor = shortRotor.parts[0];
  const swept = computeDesign(assembly(rotor, { ...rotor, pos: [0.4, 0, 0] }));
  assert.match(swept.errors[0], /share the same swept rotor plane/);
});

test('centres of mass follow shape and rotate with each part', () => {
  const dome = { type: 'hemisphere', material: 'aluminum', radius: 2 };
  const check = (actual, expected) => actual.forEach((n, i) => near(n, expected[i]));
  check(valid(assembly(dome)).com, [0, 0.75, 0]);
  const tilted = valid(assembly({ ...dome, pos: [1, 2, 3], rot: [0, 0, 90] }));
  check(tilted.com, [0.25, 2, 3]);
  const wedge = { type: 'wedge', material: 'steel', size: [6, 3, 2] };
  check(valid(assembly(wedge)).com, [1, -0.5, 0]);
  const cone = { type: 'cylinder', material: 'steel', radius: 1, radius_top: 0, height: 4, pos: [0, 2, 0] };
  near(valid(assembly(cone)).com[1], 1);
});

test('design input errors name the malformed field', () => {
  assert.throws(() => validateIncomingDesign(assembly({ ...box, pos: { x: 0, y: 0, z: 0 } })),
    { status: 400, message: 'bad_design_field', field: 'parts[0].pos' });
  assert.throws(() => validateIncomingDesign(assembly({ ...box, array: { count: '2', step: [1, 0, 0] } })),
    { status: 400, message: 'bad_design_field', field: 'parts[0].array.count' });
  assert.throws(() => validateIncomingDesign(assembly({ ...box, notes: '_' })),
    { status: 400, message: 'unknown_design_field', field: 'parts[0].notes' });
});

test('a carried v2 design that fails current rules stays readable, deletable and unloadable', async (t) => {
  const data = new URL('../../data/', import.meta.url).pathname;
  mkdirSync(data, { recursive: true });
  const dir = mkdtempSync(join(data, 'design-migration-'));
  const store = openStore(dir, 7);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const player = store.createPlayer('Design physics test');
  const entry = designContent(dense);
  // A v2 row with the ship-size exploit, copied from the same battery part.
  const battery = { ...dense.parts[0], array: undefined };
  const stats = valid(assembly(battery));
  stats.mass_kg *= 40;
  stats.cost_J *= 40;
  stats.name = dense.name;
  store.transaction(() => store.saveDesign(player.id, { ...entry, stats }));
  const ship = store.ship(player.id, 1);
  store.setCargo(ship.id, entry.id, -1, 1);
  const db = new DatabaseSync(join(dir, 'adf.db'));
  db.prepare('UPDATE design_stats SET version = ? WHERE design_id = ?').run(2, entry.id);
  db.close();

  const game = makeGame(store, { emit() {} }, () => 'http://localhost');
  await assert.rejects(game.setCargo(player, entry.id, { add: 1 }), { message: 'invalid_design' });
  const read = await game.get(entry.id, player);
  assert.deepEqual(read.design, dense);
  const { can_ship, cannot_ship, keep_out_m, ...readStats } = read.stats;
  assert.deepEqual([can_ship, cannot_ship.code, keep_out_m], [false, 'invalid_design', null]);
  assert.deepEqual(readStats, computeDesign(dense));
  assert.deepEqual((await game.manifest(player, 1)).failures, [{ design_id: entry.id, qty: 1, reason: 'invalid_design' }]);
  game.remove(player, entry.id);
  assert.equal(store.ownedDesign(player.id, entry.id), undefined);
  assert.equal((await game.manifest(player, 1)).items[0].qty, 1);
  assert.deepEqual((await game.setCargo(player, entry.id, { add: -1 })).items, []);
});

const chassis = (size, y) => ({ type: 'box', material: 'aluminum', shell: 0.003, size, pos: [0, y, 0] });
const axle = (radius, width, motor_w, x, z, steer = false) =>
  ({ type: 'wheel', radius, width, motor_w, pos: [x, radius, z], mirror: 'z', steer });
const battery = (size, pos) => ({ type: 'battery', chem: 'lfp', size, pos });
const computer = (size, pos) => ({ type: 'computer', size, pos });
const dish = (pos) => ({ type: 'starlink', size: [0.34, 0.24], pos });
const hopper = (size, pos) => ({ type: 'hopper', size, pos });

// Hand-built from DESIGN_FORMAT.md with different wheelbases, payloads and equipment.
const pioneer = assembly(
  chassis([1.5, 0.18, 1], 0.52),
  axle(0.3, 0.18, 650, 0.56, 0.68, true), axle(0.3, 0.18, 650, -0.56, 0.68),
  battery([0.58, 0.16, 0.4], [-0.22, 0.69, 0]),
  computer([0.22, 0.12, 0.28], [0.38, 0.67, 0]), dish([0.38, 0.76, 0]),
);
const utility = assembly(
  chassis([2.2, 0.2, 1.3], 0.65),
  axle(0.38, 0.24, 1100, 0.8, 0.9, true), axle(0.38, 0.24, 1100, 0, 0.9),
  axle(0.38, 0.24, 1100, -0.8, 0.9),
  battery([0.62, 0.2, 0.78], [0.4, 0.85, 0]), hopper([0.95, 0.55, 1.05], [-0.55, 1.025, 0]),
  computer([0.26, 0.16, 0.36], [0.91, 0.83, 0]), dish([0.91, 0.94, 0]),
);
const learner = {
  ...utility,
  parts: [...utility.parts,
    { type: 'box', material: 'aluminum', size: [0.5, 0.08, 0.08], pos: [1.13, 0.57, 0], rot: [0, 0, -45] },
    { type: 'scoop', width: 0.85, depth: 0.2, motor_w: 1600, pos: [1.42, 0.35, 0] },
  ],
};
const solarScout = {
  ...pioneer,
  parts: [...pioneer.parts,
    { type: 'cylinder', material: 'aluminum', radius: 0.035, height: 0.22, pos: [-0.28, 0.88, 0] },
    { type: 'solar_panel', size: [0.6, 0.7], tech: 'silicon', pos: [-0.29, 1.01, 0] },
    { type: 'light', radius: 0.05, power_w: 20, pos: [0.79, 0.54, 0] },
  ],
};

test('first rover, carrier, digger and solar scout designs get no warnings for working layouts', () => {
  for (const [design, name] of [[pioneer, 'First rover'], [utility, 'Utility carrier'],
    [learner, 'Learner digger'], [solarScout, 'Solar scout']]) {
    const stats = validateIncomingDesign({ ...design, name, kind: 'vehicle' }).stats;
    assert.equal(stats.ok, true, stats.errors.join('\n'));
    assert.deepEqual(stats.warnings, [], name);
    assert.ok(stats.perf.top_speed_mps > 0, name);
  }
  const cut = valid(learner).perf.dig;
  assert.ok(cut.rate_m3_h > 0);
  assert.ok(cut.usable_depth_m < cut.max_depth_m, 'partial usable depth is a normal soil limit');
});

test('an axle allowance reaches sideways, but an isolated light or wheel still warns', () => {
  const misplacedLight = solarScout.parts.map((p) => p.type === 'light' ? { ...p, pos: [0.79, 1.35, 0] } : p);
  const warnings = valid(assembly(...misplacedLight)).warnings;
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /light.*disconnected/);
  const misplacedWheel = pioneer.parts.map((p) => p.type === 'wheel' && p.steer ? { ...p, pos: [0.56, 0.3, 1.55] } : p);
  assert.match(valid(assembly(...misplacedWheel)).warnings.join('\n'), /wheel.*disconnected/);
});

test('nearby grounded static modules need no tie, but a distant pair and a suspended module warn', () => {
  const at = (x, y = 0.5) => ({ ...box, pos: [x, y, 0] });
  assert.deepEqual(valid(assembly(at(0), at(1.8), at(3.6))).warnings, []);
  assert.match(valid(assembly(at(0), at(100), at(101.8))).warnings.join('\n'), /100, 0.5, 0.*disconnected/);
  assert.match(valid(assembly(at(0), at(1.8, 2))).warnings.join('\n'), /1.8, 2, 0.*disconnected/);
  assert.deepEqual(valid(assembly(at(0, 0.44))).warnings, []);
});

test('a blade without a hopper may be carried with an explicit zero excavation rate', () => {
  const bladeCarrier = assembly(...learner.parts.filter(({ type }) => type !== 'hopper'));
  const stats = valid(bladeCarrier);
  assert.deepEqual(stats.warnings, []);
  assert.ok(stats.perf.dig.max_depth_m > 0);
  assert.equal(stats.perf.dig.rate_m3_h, 0);
});
