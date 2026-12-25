import { access, readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as THREE from 'three';
import { computeDesign, expandParts } from '../../shared/design.js';
import { createGround } from '../../shared/ground.js';
import { driveRates, machineModel } from '../../shared/sim/model.js';
import { lattice, terrainProvider } from '../../shared/sim/terrain.js';
import { createTerrainModel, loadSite } from '../../shared/terrain/index.js';
import { fileReader } from '../../shared/terrain/node.js';

const project = new URL('../../', import.meta.url);
const clientRoot = process.env.ADF_RANGE_ROOT;
// The shipped maps are bare. The course is on the works of the base that stood at Korolev: it has a graded road.
const layouts = new URL('shared/terrain/fixtures/', project);
const root = clientRoot ? new URL('./', pathToFileURL(clientRoot + '/')) : project;

export function missingBrowserRange() {
  return Promise.all([
    'client/src/scenes/mars/rover/physics.js', 'client/public/mars/korolev.json', 'client/public/mars/korolev.bin',
  ].map(async (file) => {
    try { await access(new URL(file, root)); }
    catch (error) { if (error.code === 'ENOENT') return file; throw error; }
    return null;
  })).then((files) => files.find(Boolean));
}

export async function measureRange() {
  const hooks = registerHooks({
    resolve(name, context, next) {
      return next(name.startsWith('@shared/') ? new URL(name.slice(1), root).href : name, context);
    },
  });
  try {
    const { createTerrain } = await import(new URL('client/src/scenes/mars/terrain.js', root));
    const { loadBase } = await import(new URL('client/src/scenes/mars/base.js', root));
    const { createSimulation, initPhysics, makeEquipment, prepareParts, STEP } =
      await import(new URL('client/src/scenes/mars/rover/physics.js', root));
    await initPhysics();
    const fetch = globalThis.fetch;
    let terrain, base;
    try {
      globalThis.fetch = async (path) => new Response(await readFile(path.endsWith('-layout.json')
        ? new URL(path.split('/').at(-1), layouts)
        : new URL(path.startsWith('/mars/') ? 'client/public' + path : path.slice(1), root)));
      terrain = await createTerrain('korolev');
      base = await loadBase('korolev', { terrain, session: { get: async () => null } });
    } finally {
      globalThis.fetch = fetch;
    }

    // The server's own ground, on the same files.
    const grids = fileReader(fileURLToPath(new URL('client/public/mars', root))), works = fileReader(fileURLToPath(layouts));
    const data = await loadSite('korolev', (name) => (name.endsWith('-layout.json') ? works : grids)(name));
    const provider = terrainProvider(createTerrainModel('korolev', data).provider());
    const { virginHeightAt } = createGround(lattice(provider));
    const measurements = [];
    // The drive runs down the town's avenue, wherever the layout has put it: a graded road some 300 m long.
    // (The site's origin, where this course began, is natural ground under the ice cliff now.) It starts
    // 25 m in from the avenue's first end and heads for its last.
    const avenue = terrain.layout.works.find((w) => w.t === 'road' && w.kind === 'avenue');
    const [a, b] = [avenue.pts[0], avenue.pts.at(-1)], run = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const sx = a[0] + (b[0] - a[0]) * 25 / run, sz = a[1] + (b[1] - a[1]) * 25 / run, heading = Math.atan2(-(b[1] - a[1]), b[0] - a[0]);
    try {
      for (const file of ['pathfinder-rover', 'hauler', 'excavator', 'starter-digger', 'starter-buggy']) {
        const design = JSON.parse(await readFile(new URL('server/test/fixtures/adf0/' + file + '.json', project)));
        const stats = computeDesign(design), model = machineModel(stats, design);
        const rates = driveRates(model, 0);
        const specs = prepareParts(expandParts(design), stats);
        const pose = {
          position: new THREE.Vector3(sx, terrain.heightAt(sx, sz) - stats.bbox.min[1] + 0.012, sz),
          rotation: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), heading),
          linear: new THREE.Vector3(), angular: new THREE.Vector3(),
        };
        // The rover as a player drives it: full throttle, with the stability control of rover/assist.js
        // (ASSIST=0 for the bare rigid body, which is faster and, bouncing, spends more per metre).
        const simulation = createSimulation({ specs, stats, terrain, pose, equipment: makeEquipment(specs, stats), assist: process.env.ASSIST !== '0' });
        let browserJ = 0, serverJ = 0, serverS = 0, distance = 0;
        let px = sx, pz = sz;
        let steps = 0;
        try {
          for (let i = 0; i < 60 / STEP; i++) {
            steps++;
            browserJ += simulation.step({ throttle: 1, steer: 0, dig: false, budgetW: stats.perf.battery_max_W });
            simulation.sync(pose);
            const { x, z } = pose.position;
            const span = Math.hypot(x - px, z - pz);
            if (span === 0 || span < 0.5 && i + 1 < 60 / STEP) continue;
            const grade = (virginHeightAt(x, z) - virginHeightAt(px, pz)) / span;
            const rate = rates(grade);
            distance += span;
            serverJ += rate.Wh_per_m * span * 3600;
            serverS += span / rate.speed_mps;
            px = x; pz = z;
            if (distance >= 80) break;
          }
        } finally {
          simulation.dispose();
        }
        measurements.push({ name: stats.name, distance, browserS: steps * STEP, serverS, browserJm: browserJ / distance,
          serverJm: serverJ / distance });
      }
    } finally {
      base.dispose();
      terrain.dispose();
    }
    return measurements;
  } finally {
    hooks.deregister();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const missing = await missingBrowserRange();
  if (missing) console.log('Browser range unavailable (' + missing + ')');
  else console.table(await measureRange());
}
