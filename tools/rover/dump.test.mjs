// What the ground refuses of a dump stays in the hopper: soil is never destroyed.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as THREE from 'three';
import { computeDesign, expandParts } from '../../shared/design.js';
import { createTerrain } from '../../client/src/scenes/mars/terrain.js';
import { createSimulation, initPhysics, makeEquipment, prepareParts } from '../../client/src/scenes/mars/rover/physics.js';

const root = new URL('../../', import.meta.url);

test('a refused dump keeps its soil in the hopper, by volume and by mass', async (t) => {
  await initPhysics();
  const fetch = globalThis.fetch;
  globalThis.fetch = async (path) => new Response(await readFile(new URL(path.startsWith('/mars/') ? `client/public${path}` : path.slice(1), root)));
  let terrain;
  try { terrain = await createTerrain('korolev'); } finally { globalThis.fetch = fetch; }
  t.after(() => terrain.dispose());
  const design = JSON.parse(await readFile(new URL('server/test/fixtures/adf0/excavator.json', root)));
  const stats = computeDesign(design), specs = prepareParts(expandParts(design), stats), equipment = makeEquipment(specs, stats);
  const pose = { position: new THREE.Vector3(0, terrain.heightAt(0, 0) - stats.bbox.min[1] + 0.012, 0), rotation: new THREE.Quaternion(),
    linear: new THREE.Vector3(), angular: new THREE.Vector3() };
  const simulation = createSimulation({ specs, stats, terrain, equipment, pose });
  t.after(() => simulation.dispose());
  // A hopper filled as a dig fills it.
  for (const hopper of equipment.hoppers) Object.assign(hopper, { volume: hopper.capacity / 2, kg: hopper.capacity / 2 * 1500 });
  simulation.step({ throttle: 0, steer: 0, dig: false, budgetW: stats.perf.battery_max_W });
  const load = () => equipment.hoppers.reduce((sum, h) => [sum[0] + h.volume, sum[1] + h.kg], [0, 0]);
  const [volume, kg] = load();
  assert.ok(volume > 0.05, 'loaded ' + volume);
  // The ground takes 40% and refuses the rest.
  const dump = terrain.dump;
  let asked = 0;
  terrain.dump = (x, z, v) => { asked = v; return v * 0.6; };
  try { assert.ok(Math.abs(simulation.dump() - volume * 0.6) < 1e-9); } finally { terrain.dump = dump; }
  assert.ok(Math.abs(asked - volume) < 1e-9);
  const [left, leftKg] = load();
  assert.ok(Math.abs(left - volume * 0.6) < 1e-9 && Math.abs(leftKg - kg * 0.6) < 1e-6, `${left} m3, ${leftKg} kg left of ${volume} m3, ${kg} kg`);
  // A dump the ground takes whole empties the hopper.
  terrain.dump = () => 0;
  try { simulation.dump(); } finally { terrain.dump = dump; }
  assert.deepEqual(load(), [0, 0]);
});
