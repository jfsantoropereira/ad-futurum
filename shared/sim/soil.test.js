// Ground with materials: one soil table for cutting, slump and wheels; the
// ramp measured from a lane's mouth; grading, sintering and heaps; and the
// terrain provider the engine reads the site's own ground through.
import assert from 'node:assert/strict';
import test from 'node:test';
import { CELL_M, createGround, encodeTile, GRADED, MAX_RELAX_NODES, PAVED } from '../ground.js';
import { GROUND, MATERIALS, SINTER, SOILS } from './soil.js';
import { lattice, terrainProvider, testTerrain } from './terrain.js';

const TAN34 = Math.tan(34 * Math.PI / 180);
const groundOf = (options) => createGround(lattice(terrainProvider(testTerrain(options))));
const volume = (ground) => {
  let sum = 0;
  for (const tile of ground.tileRefs()) for (const cell of tile.cells.values()) sum += cell[0] * CELL_M ** 2;
  return sum;
};
const steepest = (ground, [x0, z0, x1, z1]) => {
  let worst = 0;
  for (let x = x0; x <= x1; x += CELL_M) for (let z = z0; z <= z1; z += CELL_M) {
    const at = ground.heightAt(x, z);
    worst = Math.max(worst, Math.abs(ground.heightAt(x + CELL_M, z) - at) / CELL_M, Math.abs(ground.heightAt(x, z + CELL_M) - at) / CELL_M);
  }
  return worst;
};
const cpu = (fn) => {
  const from = process.cpuUsage(), value = fn(), used = process.cpuUsage(from);
  return [(used.user + used.system) / 1000, value];
};

test('the soil table gives every material what cutting, slump and wheels need, with nothing left to chance', () => {
  for (const name of MATERIALS) {
    const m = GROUND[name];
    for (const key of ['cohesion', 'friction_deg', 'hold_deg', 'kc', 'kphi', 'shear_m', 'rolling', 'froude', 'grip', 'hold', 'shear']) {
      assert.ok(Number.isFinite(m[key]) && m[key] >= 0, name + '.' + key);
    }
    assert.ok(m.hold_deg >= 34 - 1e-9, name + ' stands at least at the angle of repose');
    assert.ok(Math.abs(m.grip - Math.tan(m.friction_deg * Math.PI / 180)) < 1e-12);
  }
  assert.deepEqual(SOILS, ['dust', 'loose', 'regolith']);
  // Crusted ground is the strongest soil to cut and holds the steepest face; dust is the softest underfoot.
  assert.ok(GROUND.regolith.cohesion > GROUND.loose.cohesion && GROUND.loose.cohesion > GROUND.dust.cohesion);
  assert.ok(GROUND.regolith.hold > GROUND.loose.hold && GROUND.loose.hold === GROUND.dust.hold);
  assert.ok(GROUND.dust.kphi < GROUND.loose.kphi && GROUND.loose.kphi < GROUND.regolith.kphi && GROUND.regolith.kphi < GROUND.graded.kphi);
  // A wheel never gets more cohesion than loose soil has, whatever it stands on.
  for (const name of MATERIALS) assert.ok(GROUND[name].shear <= GROUND.loose.cohesion);
  assert.ok(GROUND.paved.road && GROUND.graded.road && !GROUND.regolith.road && GROUND.ice.drive === false);
});

test('a cut in crusted ground stands at 45 degrees, loose soil rests at 34, and what falls in is loose', () => {
  const ground = groundOf();
  let removed = 0;
  for (let n = 0; n < 60; n++) {
    removed += ground.apply({ kind: 'dig', rule: 2, x: -4, z: 0, x2: 4, z2: 0, radius: 1, depth: 0.2, rect: [-4, -1, 4, 1], target_depth_m: 1.5 }).volume_m3;
  }
  assert.ok(ground.heightAt(0, 0) < -1.45, 'the floor is at depth: ' + ground.heightAt(0, 0));
  assert.ok(Math.abs(volume(ground) + removed) < 1e-9, 'what left the ground is what was taken');
  // The wall outside the rectangle has come down to 45 degrees and no further.
  const wall = steepest(ground, [-3, 1, 3, 3]);
  assert.ok(wall <= 1 + 1e-3 && wall > 0.9, 'side wall at ' + wall);
  // Its top is nearer the edge than a wall at the angle of repose would reach (1.5 m / tan 34 = 2.2 m):
  // the face stands at 45 degrees where it is bare, with what fell from it lying at repose on its foot.
  assert.ok(ground.heightAt(0, 3) === 0 && ground.heightAt(0, 2.5) < 0, 'the wall top is within two metres of the edge');
  assert.equal(ground.materialAt(0, 3.5), 'regolith');
  // Tip a load on flat ground beside it: a cone at 34 degrees, of loose soil.
  ground.apply({ kind: 'dump', rule: 2, x: 0, z: 12, soil: [0, 6] });
  const cone = steepest(ground, [-4, 8, 4, 16]);
  assert.ok(cone <= TAN34 + 1e-3 && cone > TAN34 - 0.05, 'cone at ' + cone);
  assert.equal(ground.materialAt(0, 12), 'loose');
  assert.ok(ground.layersAt(0, 12)[2] > 1, 'the pile is recorded as loose soil');
  // Loose soil against a cut does not stand at 45 degrees: cut into the pile and its face comes to 34.
  for (let n = 0; n < 12; n++) ground.apply({ kind: 'dig', rule: 2, x: -2, z: 12, x2: 2, z2: 12, radius: 0.5, depth: 0.3, target_depth_m: 0 });
  assert.ok(steepest(ground, [-3, 9, 3, 15]) <= TAN34 + 1e-3, 'a face in loose soil at ' + steepest(ground, [-3, 9, 3, 15]));
});

test('each material is cut, kept or refused as the table says', () => {
  const patches = [{ rect: [10, -5, 20, 5], material: 'dust' }, { rect: [20.1, -5, 30, 5], material: 'loose' }, { rect: [30.1, -5, 40, 5], material: 'rock' },
    { rect: [40.1, -5, 50, 5], material: 'ice_cemented' }, { rect: [50.1, -5, 60, 5], material: 'ice' }];
  const ground = groundOf({ patches });
  const cut = (x) => ground.apply({ kind: 'dig', rule: 2, x, z: 0, radius: 1, depth: 0.3 });
  const dust = cut(15);
  assert.ok(dust.soil[0] > 0.2 && dust.soil[1] > 0, 'a dust cover comes off first, then the crust under it: ' + dust.soil);
  assert.equal(ground.materialAt(15, 0), 'regolith', 'under the dust lies crusted regolith');
  assert.ok(cut(25).soil[1] > 0 && ground.materialAt(25, 0) === 'loose');
  for (const x of [35, 45, 55]) assert.equal(cut(x).volume_m3, 0, 'nothing is cut at ' + x);
  // Soil tipped on rock can be taken off again, and no more than that.
  ground.apply({ kind: 'dump', rule: 2, x: 35, z: 0, soil: [0, 1] });
  assert.equal(ground.materialAt(35, 0), 'loose');
  let back = 0;
  for (let n = 0; n < 20; n++) back += ground.apply({ kind: 'dig', rule: 2, x: 35, z: 0, radius: 2.5, depth: 0.3 }).volume_m3;
  assert.ok(back > 0.6 && back <= 1 + 1e-9 && ground.heightAt(35, 0) >= -1e-12, 'took back ' + back);
});

test('the ramp is measured from the height at the lane’s mouth, so its real grade is the same on any slope', () => {
  for (const fall of [0, 0.08, -0.08, 0.15]) {
    // Ground rising to the east at `fall`; entry from the east (side 1), so a positive fall digs downhill.
    const ground = groundOf({ slope: [fall, 0] }), rect = [0, -3, 12, 3], grade = 0.2;
    for (let n = 0; n < 80; n++) {
      ground.apply({ kind: 'dig', rule: 2, x: 12, z: 0, x2: 0, z2: 0, radius: 1.25, depth: 0.1, rect, target_depth_m: 1, ramp: [1, grade, 1] });
    }
    const mouth = fall * 12;
    for (let x = 0.5; x <= 12; x += 0.25) {
      const floor = ground.heightAt(x, 0), run = 12 - x;
      assert.ok(floor >= mouth - grade * run - 1e-9, `fall ${fall}: floor at x=${x} is below the ramp`);
      assert.ok(floor >= fall * x - 1 - 1e-9, 'and never below the depth asked for');
    }
    // Driving out along the lane never climbs faster than the ramp's grade.
    for (let x = 1; x <= 11.5; x += 0.25) {
      const climb = (ground.heightAt(x + 0.5, 0) - ground.heightAt(x, 0)) / 0.5;
      assert.ok(climb <= grade + 1e-6, `fall ${fall}: climbing out at ${climb} at x=${x}`);
    }
    assert.ok(ground.heightAt(1, 0) < fall * 1 - 0.5, `fall ${fall}: the far end is dug`);
  }
  // The old rule measured the ramp below virgin ground: on the same downhill dig its real grade is the ramp's plus the slope's.
  const old = groundOf({ slope: [0.08, 0] });
  for (let n = 0; n < 80; n++) old.apply({ kind: 'dig', rule: 2, x: 12, z: 0, x2: 0, z2: 0, radius: 1.25, depth: 0.1, rect: [0, -3, 12, 3], target_depth_m: 1, ramp: [1, 0.2, 1] });
  assert.ok((old.heightAt(10, 0) - old.heightAt(9, 0)) <= 0.2 + 1e-6);
});

test('bites whose reads boxes are apart give the same ground in either order, to the last bit', () => {
  const bites = [
    { kind: 'dig', rule: 2, x: 0, z: 0, x2: 12, z2: 0, radius: 1.25, depth: 0.08, rect: [0, -10, 12, 10], target_depth_m: 1, ramp: [0, 0.2, 1] },
    { kind: 'dig', rule: 2, x: 0, z: 4.5, x2: 12, z2: 4.5, radius: 1.25, depth: 0.08, rect: [0, -10, 12, 10], target_depth_m: 1, ramp: [0, 0.2, 1] },
    { kind: 'dig', rule: 2, x: 0, z: -4.5, x2: 12, z2: -4.5, radius: 1.25, depth: 0.08, rect: [0, -10, 12, 10], target_depth_m: 1, ramp: [0, 0.2, 1] },
  ];
  const make = () => {
    const ground = groundOf({ slope: [0.03, 0.02] });
    // Some relief first, so slump has something to do.
    for (let n = 0; n < 6; n++) for (const bite of bites) ground.apply(bite);
    return ground;
  };
  const a = make(), b = make();
  const edits = bites.map((bite) => a.prepare(bite));
  for (let i = 0; i < edits.length; i++) for (let j = i + 1; j < edits.length; j++) {
    const p = edits[i].reads, q = edits[j].reads;
    assert.ok(p[2] < q[0] || q[2] < p[0] || p[3] < q[1] || q[3] < p[1], 'lanes three apart do not read each other’s ground: ' + p + ' | ' + q);
  }
  for (const bite of bites) a.apply(bite);
  for (const bite of [...bites].reverse()) b.apply(bite);
  assert.deepEqual(a.tileRefs().map(encodeTile).sort((p, q) => p.tx - q.tx || p.tz - q.tz), b.tileRefs().map(encodeTile).sort((p, q) => p.tx - q.tx || p.tz - q.tz));
  // An edit worked out before the others were applied is still exact when it lands after them.
  const c = make();
  const early = c.prepare(bites[0]);
  c.apply(bites[1]);
  c.apply(bites[2]);
  c.merge(early);
  assert.deepEqual(c.tileRefs().map(encodeTile).sort((p, q) => p.tx - q.tx || p.tz - q.tz), a.tileRefs().map(encodeTile).sort((p, q) => p.tx - q.tx || p.tz - q.tz));
  // Every node a bite examined lies inside its reads box, changed or not.
  assert.ok(edits[0].reads[0] <= 0 && edits[0].reads[2] >= 12 && edits[0].reads[1] <= -1.25 && edits[0].reads[3] >= 1.25);
});

test('a grading pass cuts the highs into the hopper and fills the lows from it, and marks what is on the profile', () => {
  // A bump and a hollow along a lane, on ground that should end level at 0.
  const bump = (x, z) => Math.abs(z) > 3 ? 0 : x > 3 && x < 7 ? 0.2 : x > 11 && x < 15 ? -0.2 : 0;
  const ground = createGround(lattice(terrainProvider(testTerrain({ height: bump, version: 'bump' }))));
  const plane = [0, 0, 0, 0, 0];
  let carry = [0, 0], cut = 0, fill = 0;
  const pass = (x, x2) => {
    const edit = ground.apply({ kind: 'grade', rule: 2, x, z: 0, x2, z2: 0, radius: 1.5, depth: 0.08, plane, tol: 0.03, carry, room: 3 - carry[0] - carry[1], spread_m: 2.75 });
    carry = carry.map((v, i) => v + edit.soil[i]);
    cut += edit.cut_m3;
    fill += edit.fill_m3;
    return edit;
  };
  const first = pass(0, 18);
  assert.ok(first.cut_m3 > 0.5 && first.fill_m3 > 0.5, 'one pass cuts and fills: ' + first.cut_m3 + ' ' + first.fill_m3);
  assert.ok(Math.abs(first.soil[1] - (first.cut_m3 - first.fill_m3)) < 1e-9, 'the hopper gains what was cut less what was spread');
  for (let n = 0; n < 5; n++) { pass(18, 0); pass(0, 18); }
  for (let x = 0.5; x <= 17.5; x += 0.25) for (const z of [-1, 0, 1]) {
    assert.ok(Math.abs(ground.heightAt(x, z)) <= 0.03 + 1e-9, `within tolerance at ${x},${z}: ${ground.heightAt(x, z)}`);
    assert.equal(ground.materialAt(x, z), 'graded');
    assert.equal(ground.layersAt(x, z)?.[4], GRADED);
  }
  assert.ok(Math.abs(cut - fill - carry[0] - carry[1]) < 1e-9 && carry[1] >= -1e-12, 'cut = fill + carried');
  let virgin = 0;
  for (let x = 0; x <= 18; x += CELL_M) for (let z = -3; z <= 3; z += CELL_M) virgin += 0;
  assert.ok(Math.abs(volume(ground) + carry[0] + carry[1] + virgin) < 1e-9, 'soil is conserved');
  assert.equal(ground.materialAt(9, 2.5), 'regolith', 'outside the lane nothing is marked');
  // A cut through graded ground takes the mark away with the surface.
  ground.apply({ kind: 'dig', rule: 2, x: 9, z: 0, radius: 1, depth: 0.2 });
  assert.notEqual(ground.materialAt(9, 0), 'graded');
  // With nothing carried and nothing to cut, a hollow stays a hollow.
  const hollow = createGround(lattice(terrainProvider(testTerrain({ height: (x) => x > 4 && x < 8 ? -0.3 : 0, version: 'hollow' }))));
  const dry = hollow.apply({ kind: 'grade', rule: 2, x: 0, z: 0, x2: 12, z2: 0, radius: 1, depth: 0.08, plane, tol: 0.03, carry: [0, 0], room: 3, spread_m: 2.5 });
  assert.equal(dry.fill_m3, 0);
  assert.ok(hollow.heightAt(6, 0) < -0.29);
});

test('sintering makes a slab at the table’s density and energy, settles the surface, and nothing digs through it', () => {
  const ground = groundOf();
  const thickness = 0.14;
  const edit = ground.apply({ kind: 'pave', rule: 2, x: 0, z: 0, x2: 4, z2: 0, radius: 2, thickness });
  // 4 m of lane, 4 m wide: 17 rows of 16 nodes.
  assert.equal(edit.nodes, 17 * 16);
  assert.ok(Math.abs(edit.mass_kg - edit.nodes * CELL_M ** 2 * thickness * SINTER.density) < 1e-9);
  assert.equal(SINTER.J_per_kg, 3.6e6);
  // The slab is denser than the soil it was made of, so the surface settles.
  const settle = thickness * (SINTER.density / 1500 - 1);
  assert.ok(Math.abs(ground.heightAt(2, 0) + settle) < 1e-12, 'settled ' + ground.heightAt(2, 0));
  assert.equal(ground.materialAt(2, 0), 'paved');
  assert.deepEqual(ground.layersAt(2, 0).slice(3), [-settle, PAVED, thickness]);
  assert.ok(Math.abs(volume(ground) + edit.nodes * CELL_M ** 2 * settle) < 1e-9, 'the volume that went is the densification');
  assert.equal(ground.apply({ kind: 'pave', rule: 2, x: 0, z: 0, x2: 4, z2: 0, radius: 2, thickness }).nodes, 0, 'a slab is not sintered twice');
  assert.equal(ground.apply({ kind: 'dig', rule: 2, x: 2, z: 0, radius: 1, depth: 0.3 }).volume_m3, 0, 'a blade does not cut a slab');
  // Soil tipped on a slab lies on it as loose soil and comes off again down to the slab.
  ground.apply({ kind: 'dump', rule: 2, x: 2, z: 0, soil: [0, 0.4] });
  assert.equal(ground.materialAt(2, 0), 'loose');
  let off = 0;
  for (let n = 0; n < 10; n++) off += ground.apply({ kind: 'dig', rule: 2, x: 2, z: 0, radius: 2, depth: 0.3, rect: [0.5, -1.5, 3.5, 1.5] }).volume_m3;
  assert.ok(off > 0.2 && ground.heightAt(2, 0) >= -settle - 1e-12 && ground.materialAt(2, 0) === 'paved', 'cleared to the slab: ' + off);
  // Tiles carry the marks and come back the same.
  const again = createGround(lattice(terrainProvider(testTerrain())), undefined, ground.tileRefs().map(encodeTile));
  assert.deepEqual(again.tileRefs().map(encodeTile), ground.tileRefs().map(encodeTile));
  assert.equal(again.materialAt(2, 0), 'paved');
  assert.ok(ground.tileRefs().map(encodeTile).some((tile) => tile.surface?.length && tile.cells.length));
  // On rock there is nothing to sinter.
  assert.equal(groundOf({ material: 'rock' }).apply({ kind: 'pave', rule: 2, x: 0, z: 0, x2: 4, z2: 0, radius: 2, thickness }).nodes, 0);
});

test('a heap grows under a stacker’s head to a crown limit, and what does not fit is not placed', () => {
  const ground = groundOf();
  const offered = [0.5, 9.5];
  const first = ground.apply({ kind: 'dump', rule: 2, x: 0, z: 0, soil: offered, top_m: 1, spread_m: 3 });
  assert.ok(first.volume_m3 > 2 && first.volume_m3 < 2.6, 'a one-metre cone holds about 2.3 m³: ' + first.volume_m3);
  assert.ok(Math.abs(first.soil[0] / first.volume_m3 - 0.05) < 1e-9, 'dust and regolith in the proportion offered');
  assert.ok(ground.heightAt(0, 0) <= 1 + 1e-9 && ground.heightAt(0, 0) > 0.9);
  assert.ok(Math.abs(volume(ground) - first.volume_m3) < 1e-9);
  // Lift by lift the same head rises, never past its limit, always at repose.
  let placed = first.volume_m3;
  for (let lift = 2; lift <= 4; lift++) placed += ground.apply({ kind: 'dump', rule: 2, x: 0, z: 0, soil: [0, 200], top_m: lift, spread_m: lift / TAN34 + 1 }).volume_m3;
  assert.ok(ground.heightAt(0, 0) <= 4 + 1e-9 && ground.heightAt(0, 0) > 3.9);
  assert.ok(Math.abs(placed - Math.PI / 3 * 4 * (4 / TAN34) ** 2) / placed < 0.03, 'a four-metre cone: ' + placed);
  assert.ok(steepest(ground, [-7, -7, 7, 7]) <= TAN34 + 1e-3);
  assert.ok(ground.apply({ kind: 'dump', rule: 2, x: 0, z: 0, soil: [0, 5], top_m: 4, spread_m: 7 }).volume_m3 < 0.1, 'a head at its limit takes next to nothing');
});

test('one bite’s slump is capped, so no bite costs more than a few milliseconds', () => {
  // The worst case: a full-length strip along the wall of a two-metre pit in loose ground.
  const ground = groundOf({ material: 'loose' });
  for (let layer = 0; layer < 8; layer++) for (let z = -9; z <= 9; z += 1.5) {
    ground.apply({ kind: 'dig', rule: 2, x: -10, z, x2: 10, z2: z, radius: 1.5, depth: 0.3, rect: [-10, -10, 10, 10], target_depth_m: 2 });
  }
  let worst = 0, most = 0;
  for (const radius of [0.4, 1.25, 2.5]) for (let n = 0; n < 3; n++) {
    const [ms, edit] = cpu(() => ground.apply({ kind: 'dig', rule: 2, x: -10, z: 9.5, x2: 10, z2: 9.5, radius, depth: 0.35, rect: [-10, -10, 10, 10], target_depth_m: 2 }));
    worst = Math.max(worst, ms);
    most = Math.max(most, edit.work);
  }
  // Counted work is bounded by construction; the time is a loose check on a busy machine.
  assert.ok(most <= 4 * (MAX_RELAX_NODES + 40000), 'work ' + most);
  assert.ok(worst < 40, 'a wall strip took ' + worst + ' ms of CPU');
  const pile = groundOf();
  let tip = 0;
  for (let i = 0; i < 120; i++) tip = Math.max(tip, cpu(() => pile.apply({ kind: 'dump', rule: 2, x: 50, z: 50, soil: [0, 1.2] }))[0]);
  assert.ok(tip < 40, 'a tip took ' + tip + ' ms of CPU');
});

test('the terrain provider: one interface, checked at the door, remembered at the lattice, with a test double', () => {
  const provider = terrainProvider(testTerrain({ slope: [0.08, -0.02], level: 3, material: 'dust', patches: [{ rect: [0, 0, 4, 4], material: 'rock' }] }));
  assert.deepEqual(Object.keys(provider).sort(), ['bounds', 'heightAt', 'lat', 'lon', 'materialAt', 'name', 'version']);
  assert.equal(provider.heightAt(10, 10), 3 + 0.8 - 0.2);
  assert.equal(provider.materialAt(1, 1), 'rock');
  assert.equal(provider.materialAt(9, 9), 'dust');
  assert.equal(provider.bounds.length, 4);
  // What cannot be used is refused before a site is built on it.
  assert.throws(() => terrainProvider({}), /heightAt/);
  assert.throws(() => terrainProvider({ heightAt: () => NaN }), /number/);
  assert.throws(() => terrainProvider({ heightAt: () => 0, materialAt: () => 'cheese' }), /unknown material/);
  assert.throws(() => terrainProvider({ heightAt: () => 0, bounds: [0, 0, 0, 0] }), /bounds/);
  // The lattice asks the provider once a node and gives back exactly what it said.
  let calls = 0;
  const counted = terrainProvider({ heightAt: (x, z) => { calls++; return Math.sin(x) + Math.cos(z); }, materialAt: (x) => x < 0 ? 'loose' : 'regolith', version: 'counted' });
  const start = calls, grid = lattice(counted);
  for (let pass = 0; pass < 3; pass++) for (let gx = -40; gx < 40; gx++) for (let gz = -40; gz < 40; gz++) {
    assert.equal(grid.node(gx, gz), Math.sin(gx * 0.25) + Math.cos(gz * 0.25));
    assert.equal(grid.material(gx, gz), gx < 0 ? 'loose' : 'regolith');
  }
  assert.equal(calls - start, 80 * 80);
  // A small cache forgets old blocks and asks again: still the same answers.
  const small = lattice(counted, { blocks: 2 });
  for (const gx of [0, 100, 200, 300, 0]) assert.equal(small.node(gx, 0), Math.sin(gx * 0.25) + 1);
  assert.ok(small.size() <= 2);
  // A ground built on it interpolates between nodes and reports the site's own material.
  const ground = createGround(grid);
  assert.ok(Math.abs(ground.heightAt(0.125, 0) - (grid.node(0, 0) + grid.node(1, 0)) / 2) < 1e-12);
  assert.equal(ground.baseMaterialAt(-3, 0), 'loose');
});
