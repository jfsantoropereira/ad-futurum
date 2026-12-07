import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { computeDesign, computePart, expandParts, reactorGeometry } from '../../shared/design.js';
import '../../shared/v3/compat.js';

const json = (url) => JSON.parse(readFileSync(url, 'utf8'));

test('Season 0 designs validate without warnings and retain their reviewed physical stats', () => {
  const content = new URL('../../content/season0/', import.meta.url);
  const files = readdirSync(content).filter((file) => file.endsWith('.json') && !file.startsWith('site-') && file !== 'seed-proofs.json');
  const rows = files.map((file) => {
    const stats = computeDesign(json(new URL(file, content)));
    assert.ok(stats.ok, `${file}: ${stats.errors.join(', ')}`);
    assert.deepEqual(stats.warnings, [], file);
    const s = stats, p = stats.perf;
    if (s.counts.rotor) assert.ok(p.can_fly, `${file}: ${stats.warnings.join(', ')}`);
    return [file, [s.mass_kg, s.cost_J, s.parts, s.bbox, s.hull, s.states,
      p.battery_Wh, p.battery_max_W, p.solar_W, p.compute_W, p.reactor_W, p.reactor_radiator_m2,
      p.reactor_keep_out_radius_m, p.fabricator_W, p.hopper_m3, p.hopper_kg, p.tank_contents_kg]];
  });
  // Reviewed Season 0 geometry, including the Stage 4A proved adf/1 vehicle suite.
  assert.equal(createHash('sha256').update(JSON.stringify(rows)).digest('hex'), '2fff288b663a444c92094879d720459b07476d3290335706fd15664749c48f17');
});

test('make-energy is the sum of part energy and the only published design cost', () => {
  const parts = [
    { type: 'box', material: 'steel', size: [1, 1, 1], pos: [0, 0.5, 0] },
    { type: 'battery', chem: 'lfp', size: [0.5, 0.2, 0.5], pos: [0, 1.1, 0] },
  ];
  const stats = computeDesign({ name: 'Make-energy', parts });
  assert.ok(stats.ok);
  assert.equal(stats.cost_J, stats.parts.reduce((sum, part) => sum + part.energy_J, 0));
  assert.deepEqual(Object.keys(stats).filter((key) => key.endsWith('_J')), ['cost_J']);
});

test('stowed poses preserve array and mirror copies and deployed physics', () => {
  const panel = {
    type: 'solar_panel', size: [4, 1], pos: [0, 3, 6], mirror: 'z',
    array: { count: [2, 1, 1], step: [5, 0, 0] },
  };
  const original = { name: 'Folding array', parts: [panel] };
  const folding = { ...original, parts: [{ ...panel, stowed: { pos: [0, 1, 2], rot: [0, 90, 0] } }] };
  const stats = computeDesign(folding);
  const { states, ...rest } = stats;
  assert.deepEqual(rest, computeDesign(original));
  assert.deepEqual(states.deployed, { bbox: rest.bbox, hull: rest.hull });
  assert.ok(states.stowed.hull.y < states.deployed.hull.y);
  const packed = expandParts(folding, 'stowed');
  assert.deepEqual(expandParts(folding), expandParts(original));
  assert.equal(packed.length, 4);
  assert.deepEqual(packed.map(({ pos: [x, y] }) => [x, y]), [[0, 1], [5, 1], [0, 1], [5, 1]]);
  assert.deepEqual(packed.map(({ rot }) => rot[1]), [90, 90, -90, -90]);
});

test('stowing cannot introduce solid envelope overlaps across expanded copies or parts', () => {
  const box = { type: 'box', material: 'steel', shell: 0.002, size: [2, 2, 2] };
  const grid = Array.from({ length: 64 }, (_, i) => ({
    ...box, pos: [2 * (i % 8), 1, 2 * Math.floor(i / 8)], stowed: { pos: [0, 1, 0] },
  }));
  const mirrored = [{ ...box, pos: [1, 1, 1], mirror: 'xz', stowed: { pos: [0, 1, 0] } }];
  const reactorAndTank = [
    { type: 'reactor', power_w: 1000, pos: [5, 1, 5], stowed: { pos: [0, 1, 0] } },
    { type: 'tank', radius: 0.5, height: 1, pos: [0, 1, 0] },
  ];
  const rotated = [
    { ...box, size: [4, 1, 0.2], rot: [0, 45, 0], pos: [5, 1, 0], stowed: { pos: [0, 1, 0] } },
    { ...box, size: [4, 1, 0.2], rot: [0, 45, 0], pos: [0.13, 1, 0.13] },
  ];
  for (const parts of [grid, mirrored, reactorAndTank, rotated]) {
    const stats = computeDesign({ name: 'Clipped cargo', parts });
    assert.equal(stats.ok, false);
    assert.match(stats.errors[0], /stowed.*overlap/i);
  }
  // These parallel beams have overlapping world-aligned bounds but clear solid envelopes.
  rotated[1].pos = [0.15, 1, 0.15];
  assert.ok(computeDesign({ name: 'Clear beams', parts: rotated }).ok);
  // The same two parts may overlap if their deployed envelopes overlap too.
  rotated[1].pos = [0.13, 1, 0.13];
  rotated[0].pos = [-0.5, 1, 0.5];
  assert.ok(computeDesign({ name: 'Overlapping beams', parts: rotated }).ok);
  // A different copy overlapping in the deployed state cannot exempt a new collision.
  const array = { ...box, pos: [0, 1, 0], array: { count: [3, 1, 1], step: [2, 0, 0] } };
  const moving = { ...box, pos: [0, 1, 0], stowed: { pos: [2, 1, 0] } };
  assert.equal(computeDesign({ name: 'Array overlap', parts: [array, moving] }).ok, false);
});

test('a stowed pair cannot deepen a deployed overlap beyond one micrometre', () => {
  const box = { type: 'box', material: 'aluminum', shell: 0.001, size: [4, 4, 4] };
  const stats = (parts) => computeDesign({ name: 'Fold depth', parts });
  for (const stowedX of [4 - 2.5e-6, 4 - 4e-6, 0]) {
    const moving = { ...box, pos: [4 - 2e-6, 0, 0], stowed: { pos: [stowedX, 0, 0] } };
    const computed = stats([box, moving]);
    assert.equal(computed.ok, stowedX === 4 - 2.5e-6);
    if (!computed.ok) assert.match(computed.errors[0], /stowed.*overlap/);
  }

  const rods = Array.from({ length: 64 }, (_, i) => {
    const angle = i * Math.PI / 32;
    return {
      ...box, size: [4, 0.3, 0.3], pos: [1.99 * Math.cos(angle), 0, -1.99 * Math.sin(angle)],
      rot: [0, i * 360 / 64, 0], stowed: { pos: [0, 0, 0], rot: [0, 0, 0] },
    };
  });
  assert.equal(stats(rods).ok, false);
  // A common-looking translation must not exempt a collision if large
  // coordinates rounded distinct positions onto one another.
  assert.equal(stats([0, 0.5].map((x) => ({
    ...box, pos: [x, 0, 0], stowed: { pos: [1e16, 0, 0] },
  }))).ok, false);
});

test('a nine-metre dome ships as a box with the same fabric mass and cost', () => {
  const dome = { type: 'hemisphere', radius: 4.5, material: 'fabric', shell: 0.004 };
  const original = { name: 'Dome', parts: [dome] };
  const stowed = { pos: [0, 0.25, 0], size: [2, 0.5, 2] };
  const inflatable = { ...original, parts: [{ ...dome, stowed }] };
  const { states, ...unchanged } = computeDesign(inflatable);
  assert.deepEqual(unchanged, computeDesign(original));
  assert.deepEqual(states.stowed.bbox, { min: [-1, 0, -1], max: [1, 0.5, 1], size: [2, 0.5, 2] });
  assert.deepEqual(states.deployed.bbox.size, [9, 4.5, 9]);
  assert.equal(expandParts(inflatable, 'stowed')[0].type, 'box');
  assert.equal(expandParts(inflatable, 'deployed')[0].type, 'hemisphere');
  assert.equal(computeDesign({ ...original, parts: [{ ...dome, stowed: { size: [0.01, 0.01, 0.01] } }] }).ok, false);
  assert.equal(computeDesign({ ...original, parts: [{ ...dome, material: 'steel', stowed }] }).ok, false);
  assert.equal(computeDesign({ ...original, parts: [{ ...dome, stowed: { power_w: 5 } }] }).ok, false);
});

test('minimum shell walls and fold allowance apply to different materials and poses', () => {
  const checks = [
    [{ type: 'sphere', material: 'fabric', radius: 200, shell: 1e-9, stowed: { size: [0.1, 0.1, 0.1] } }, /shell/],
    [{ type: 'sphere', material: 'fabric', radius: 200, shell: 1e-9 }, /shell/],
    [{ type: 'box', material: 'steel', size: [1, 1, 1], shell: 0.00099 }, /shell/],
    [{ type: 'box', material: 'cfrp', size: [1, 1, 1], shell: 0.00079 }, /shell/],
    [{ type: 'tank', radius: 1, height: 4, shell: 0.0001 }, /shell/],
  ];
  for (const [part, error] of checks) {
    const stats = computeDesign({ name: 'Thin wall', parts: [part] });
    assert.equal(stats.ok, false);
    assert.match(stats.errors[0], error);
  }
  const fabric = { type: 'box', material: 'fabric', size: [1, 1, 1], shell: 0.001 };
  const { volume_m3 } = computePart(fabric);
  for (const [allowance, fits] of [[1.99, false], [2, true]]) {
    const part = { ...fabric, stowed: { size: [1, 1, allowance * volume_m3] } };
    assert.equal(computeDesign({ name: 'Fabric bundle', parts: [part] }).ok, fits);
  }
});

test('reactors scale mass, heat rejection and siting radius with rated electrical power', () => {
  const reactor = { type: 'reactor', power_w: 8000 };
  const geometry = reactorGeometry(reactor);
  assert.equal(geometry.mass_kg, 1304);
  assert.equal(geometry.waste_heat_W, 24000);
  assert.ok(Math.abs(geometry.radiator_area_m2 - 6.01975409) < 1e-8);
  assert.ok(Math.abs(geometry.keep_out_radius_m - 89.4427191) < 1e-8);
  const second = { ...reactor, power_w: 1000 };
  const parts = [reactor, second, { type: 'solar_panel', size: [1, 1] }];
  const stats = computeDesign({ name: 'Power', parts });
  assert.ok(stats.ok, stats.errors.join(', '));
  assert.deepEqual(stats.bbox.size, geometry.size);
  assert.equal(stats.mass_kg, 1304 + reactorGeometry(second).mass_kg + 3);
  assert.equal(stats.parts[0].energy_J, 1304 * 80e6);
  assert.equal(stats.perf.reactor_W, 9000);
  assert.equal(stats.perf.reactor_radiator_m2, geometry.radiator_area_m2 + reactorGeometry(second).radiator_area_m2);
  assert.equal(stats.perf.reactor_keep_out_radius_m, geometry.keep_out_radius_m);
  assert.equal(stats.perf.solar_W, 100);
  const maximum = { ...reactor, power_w: 40000 };
  const atMaximum = reactorGeometry(maximum);
  assert.ok(computeDesign({ name: 'Surface power', parts: [maximum] }).ok);
  assert.equal(atMaximum.mass_kg, 5900);
  assert.equal(atMaximum.waste_heat_W, 120000);
  assert.equal(atMaximum.keep_out_radius_m, 200);
  assert.ok(Math.abs(atMaximum.radiator_area_m2 - geometry.radiator_area_m2 * 5) < 1e-8);
  for (const power_w of [undefined, 999, 40001]) {
    assert.equal(computeDesign({ name: 'Power', parts: [{ ...reactor, power_w }] }).ok, false);
  }
});
