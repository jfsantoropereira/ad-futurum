// Why does the engine refuse a straight leg? node tools/machines/legtest.mjs <site> <design file> x0 z0 x1 z1 [loaded]
// Prints the ground along it and the first stride the engine's own leg test refuses.
import fs from 'node:fs';
import { loadTerrainModel } from '../../shared/terrain/node.js';
import { computeDesign } from '../../shared/design.js';
import { machineModel } from '../../shared/sim/model.js';
import { createGround } from '../../shared/ground.js';
import { lattice, terrainProvider } from '../../shared/sim/terrain.js';
import { legs } from '../../server/world-actions.js';
const [site, file, x0, z0, x1, z1, loaded] = process.argv.slice(2);
const terrain = await loadTerrainModel(site);
const provider = terrainProvider(terrain.provider());
const ground = createGround(lattice(provider, { blocks: 65536 }));
const d = JSON.parse(fs.readFileSync(new URL(`../../content/season0/${file}`, import.meta.url)));
const model = machineModel(computeDesign(d), d);
const site0 = { ground, provider, onRoad: () => false };
const test = legs(site0, { kind: 'machine', deployed: true, state: { pos: [0, 0], soil: [0, 0] } }, model, loaded ? model.hopper_kg || 16700 : 0);
const a = [+x0, +z0], b = [+x1, +z1];
const r = test.edge(a, b);
console.log('edge', r, 'of', Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.5), 'clearance', model.clearance_m, 'axles', model.axles);
const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.5);
for (let i = 0; i <= n; i++) { const x = a[0] + (b[0] - a[0]) * i / n, z = a[1] + (b[1] - a[1]) * i / n; if (Math.abs(i - Math.abs(r)) < 8) console.log(i, x.toFixed(2), z.toFixed(2), ground.heightAt(x, z).toFixed(3), terrain.surfaceAt(x, z), terrain.materialAt(x, z)); }
