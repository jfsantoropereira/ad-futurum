import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import test from 'node:test';
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { computeDesign, expandParts } from '../../shared/design.js';
import { createTerrain } from '../../client/src/scenes/mars/terrain.js';
import { mulberry32 } from '../../client/src/scenes/mars/sky.js';
import { makeFlight } from '../../client/src/scenes/mars/rover/flight.js';
import { createSimulation, initPhysics, makeEquipment, makeGround, prepareParts, STEP } from '../../client/src/scenes/mars/rover/physics.js';

const root = new URL('../../', import.meta.url);
const load = async (file) => JSON.parse(await readFile(new URL(`server/test/fixtures/adf0/${file}.json`, root)));
const hooks = registerHooks({
  resolve(name, context, next) {
    return next(name.startsWith('@shared/') ? new URL(name.slice(1), root).href : name, context);
  },
});
const { loadBase } = await import('../../client/src/scenes/mars/base.js');
hooks.deregister();

async function loadSite(site) {
  const fetch = globalThis.fetch;
  globalThis.fetch = async (path) => {
    const relative = path.startsWith('/mars/') ? `client/public${path}` : path.slice(1);
    return new Response(await readFile(new URL(relative, root)));
  };
  try {
    const terrain = await createTerrain(site);
    const base = await loadBase(site, { terrain, session: { get: async () => null } });
    return { terrain, base };
  } finally {
    globalThis.fetch = fetch;
  }
}

function makeRange(design, terrain, { x = 0, z = 0, y, obstacles, aircraft = false } = {}) {
  const stats = computeDesign(design);
  assert.ok(stats.ok, stats.errors?.join(', '));
  const specs = prepareParts(expandParts(design), stats);
  const equipment = makeEquipment(specs, stats);
  const pose = {
    position: new THREE.Vector3(x, y ?? terrain.heightAt(x, z) - stats.bbox.min[1] + 0.012, z),
    rotation: new THREE.Quaternion(),
    linear: new THREE.Vector3(), angular: new THREE.Vector3(),
  };
  const flight = aircraft ? makeFlight(specs, stats, pose) : null;
  const simulation = createSimulation({ specs, stats, terrain, equipment, pose, flight, obstacles });
  return { stats, equipment, pose, simulation };
}

test('Mars collider follows the terrain lattice at both sites', async (t) => {
  await initPhysics();
  const random = mulberry32(151);
  for (const site of ['jezero', 'korolev']) {
    const { terrain, base } = await loadSite(site);
    const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
    const ground = makeGround(world, terrain);
    try {
      const half = terrain.size / 2;
      const centers = [[0, 0], [10, -15], [-61, 50], [half - 10, half - 10], [-half + 10, half - 10]];
      // on the base's worked ground too: the middle of every fourth graded plane, and every pit
      const works = terrain.layout?.works || [], mid = (poly) => [poly.reduce((a, p) => a + p[0], 0) / poly.length, poly.reduce((a, p) => a + p[1], 0) / poly.length];
      centers.push(...works.filter((w) => w.t === 'plane').filter((_, i) => i % 4 === 0).map((w) => mid(w.poly)), ...works.filter((w) => w.t === 'pit').map((w) => mid(w.poly)));
      for (let i = 0; i < 30; i++) centers.push([(random() - 0.5) * terrain.size, (random() - 0.5) * terrain.size]);
      if (site === 'korolev') centers.push(terrain.meta.ice.centre, [2000, 4000], [-3000, 13000]);
      let worst = 0, count = 0;
      function check(cx, cz, radius, force = false) {
        const collider = ground.update({ x: cx, z: cz }, force);
        for (let i = 0; i < 96; i++) {
          const x = cx + (random() - 0.5) * 2 * radius;
          const z = cz + (random() - 0.5) * 2 * radius;
          const expected = terrain.heightAt(x, z);
          const start = expected + 5;
          const ray = new RAPIER.Ray({ x, y: start, z }, { x: 0, y: -1, z: 0 });
          const hit = collider.castRay(ray, 10, false);
          assert.ok(typeof hit === 'number' && hit >= 0, `${site}: missed ground at ${x}, ${z}`);
          const error = Math.abs(start - hit - expected);
          assert.ok(error <= 0.025, `${site}: ground differs by ${error} m at ${x}, ${z}`);
          worst = Math.max(worst, error);
          count++;
        }
      }
      for (const [x, z] of centers) check(x, z, 7);
      check(0, 0, 2);
      terrain.dig(0, 0, 1.2, 0.4);
      terrain.dump(1.3, 1, 0.35);
      check(0, 0, 2, true);
      t.diagnostic(`${site}: ${count} rays, max error ${(worst * 1000).toFixed(2)} mm`);
    } finally {
      ground.dispose();
      world.free();
      base.dispose();
      terrain.dispose();
    }
  }
});

test('Pup, Mole and Badger stay on Korolev ground for 60 simulated seconds', async (t) => {
  await initPhysics();
  const { terrain, base } = await loadSite('korolev');
  t.after(() => { base.dispose(); terrain.dispose(); });
  for (const file of ['starter-buggy', 'pathfinder-rover', 'excavator']) {
    const { stats, pose, simulation } = makeRange(await load(file), terrain);
    const start = pose.position.clone();
    let minClearance = Infinity, maxClearance = -Infinity, distance = 0, spent = 0;
    try {
      for (let i = 0; i < 60 / STEP; i++) {
        const { x, z } = pose.position;
        spent += simulation.step({ throttle: 1, steer: 0, dig: false, budgetW: stats.perf.battery_max_W });
        simulation.sync(pose);
        distance += Math.hypot(pose.position.x - x, pose.position.z - z);
        const clearance = pose.position.y + stats.bbox.min[1] - terrain.heightAt(pose.position.x, pose.position.z);
        minClearance = Math.min(minClearance, clearance);
        maxClearance = Math.max(maxClearance, clearance);
        if (process.env.TRACE && i % 120 === 0) { const q = pose.rotation, upY = 1 - 2 * (q.x * q.x + q.z * q.z); console.log(stats.name, (i*STEP).toFixed(1), 'x', pose.position.x.toFixed(1), 'z', pose.position.z.toFixed(1), 'c', clearance.toFixed(2), 'v', Math.hypot(pose.linear.x, pose.linear.z).toFixed(1), 'upY', upY.toFixed(2), 'rocks', terrain.rocksNear(pose.position.x, pose.position.z, 4).filter((r) => r.radius > 0.2).map((r) => Math.hypot(r.x - pose.position.x, r.z - pose.position.z).toFixed(1) + '/r' + r.radius.toFixed(2) + '/top' + (r.y + r.radius - terrain.heightAt(r.x, r.z)).toFixed(2)).join(' ')); }
        assert.ok(clearance > -0.35 && clearance < 1.6, `${stats.name}: ${clearance} m clearance at ${(i * STEP).toFixed(2)} s`);
      }
      assert.ok(pose.position.distanceTo(start) > 30, `${stats.name} did not travel across the range`);
      t.diagnostic(`${stats.name}: ${distance.toFixed(1)} m, clearance ${minClearance.toFixed(2)} to ${maxClearance.toFixed(2)} m, ${(spent / distance).toFixed(0)} J/m`);
    } finally {
      simulation.dispose();
    }
  }
});

test('a placed Korolev power hub blocks a rover and an airborne aircraft', async (t) => {
  await initPhysics();
  const { terrain, base } = await loadSite('korolev');
  t.after(() => { base.dispose(); terrain.dispose(); });
  assert.equal(base.obstacles.length, base.placements.length);
  // The solar field's hub: it stands square to the site's axes on a level pad, so its west wall is at center.x - half.x.
  const habitat = base.obstacles[base.placements.findIndex(({ key }) => key === 'hub-solar')];
  assert.ok(habitat, 'the Korolev base has no hub-solar');
  const { center, half } = habitat;
  const wall = center.x - half.x;
  for (const [file, aircraft] of [['starter-buggy', false], ['starter-flyer', true]]) {
    const design = await load(file);
    const start = { x: wall - 7, z: center.z, y: aircraft ? center.y : undefined, aircraft };
    function advance(obstacles) {
      const { pose, stats, simulation } = makeRange(design, terrain, { ...start, obstacles });
      try {
        let furthestX = -Infinity;
        let flewAtWall = false;
        for (let i = 0; i < 8 / STEP; i++) {
          simulation.step({
            throttle: 1, steer: 0, lift: aircraft && i === 0 ? 1 : 0, dig: false,
            budgetW: stats.perf.battery_max_W,
          });
          simulation.sync(pose);
          if (aircraft && Math.abs(pose.position.x - wall) < 3) {
            flewAtWall ||= Math.abs(pose.position.y - center.y) < half.y - 0.6;
          }
          furthestX = Math.max(furthestX, pose.position.x);
        }
        if (aircraft) assert.ok(flewAtWall, 'Aircraft did not approach the habitat at flying height');
        return furthestX;
      } finally {
        simulation.dispose();
      }
    }
    const unobstructed = advance([]);
    const blocked = advance([habitat]);
    assert.ok(unobstructed > wall + 1, `${file} did not reach the habitat at ${wall}: ${unobstructed}`);
    assert.ok(blocked > start.x + 2 && blocked < wall + 0.1, `${file} did not stop at the habitat: ${blocked}`);
    t.diagnostic(`${file}: stopped ${(wall - blocked).toFixed(2)} m before the wall, crossed by ${(unobstructed - wall).toFixed(2)} m without it`);
  }
});
