#!/usr/bin/env node
// What the server's terrain provider costs a call: the shared height model as
// the engine reads it (through terrainProvider() and lattice()). Least CPU
// time of several rounds over fresh nodes each round, after a first round has
// warmed the model's own caches (steepness tiles, crater cells, compiled code).
//   node tools/mars/providercost.mjs [jezero|korolev|both]
import { loadElevation } from '../../server/elevation.js';
import { lattice, terrainProvider } from '../../shared/sim/terrain.js';

const which = process.argv[2] || 'both';
const cpu = () => process.cpuUsage().user / 1000;
const providers = await loadElevation(null, undefined, 'founder');
for (const site of which === 'both' ? ['jezero', 'korolev'] : [which]) {
  const p = terrainProvider(providers.get(site));
  const out = {};
  const best = (name, n, fn) => { let b = Infinity; for (let r = 0; r < 7; r++) { const t = cpu(); fn(r); const us = (cpu() - t) * 1000 / n; if (r && us < b) b = us; } out[name] = +b.toFixed(b < 0.1 ? 3 : 2); };
  // Dense: a 64 x 64 block of new nodes each round, as a lane or a scan asks. 600 m out, where nothing is graded.
  best('heightAt, new nodes, dense', 4096, (r) => { for (let j = 0; j < 64; j++) for (let i = 0; i < 64; i++) p.heightAt(600 + r * 16 + i * 0.25, 500 + j * 0.25); });
  best('materialAt, new nodes, dense', 4096, (r) => { for (let j = 0; j < 64; j++) for (let i = 0; i < 64; i++) p.materialAt(900 + r * 16 + i * 0.25, 500 + j * 0.25); });
  // Sparse: one node every 2 m, as the reach map asks.
  best('heightAt, new nodes, 2 m apart', 4096, (r) => { for (let j = 0; j < 64; j++) for (let i = 0; i < 64; i++) p.heightAt(1300 + i * 2, 300 + r * 128 + j * 2); });
  best('materialAt, new nodes, 2 m apart', 4096, (r) => { for (let j = 0; j < 64; j++) for (let i = 0; i < 64; i++) p.materialAt(1500 + i * 2, 300 + r * 128 + j * 2); });
  const grid = lattice(p);
  for (let j = 0; j < 64; j++) for (let i = 0; i < 64; i++) { grid.node(4000 + i, 4000 + j); grid.material(4000 + i, 4000 + j); }
  best('lattice().node, asked before', 4096 * 20, () => { for (let k = 0; k < 20; k++) for (let j = 0; j < 64; j++) for (let i = 0; i < 64; i++) grid.node(4000 + i, 4000 + j); });
  best('lattice().material, asked before', 4096 * 20, () => { for (let k = 0; k < 20; k++) for (let j = 0; j < 64; j++) for (let i = 0; i < 64; i++) grid.material(4000 + i, 4000 + j); });
  const h = new Float32Array(128 * 128), m = new Uint8Array(128 * 128);
  best('heights(), 128 x 128 block', 16384, (r) => p.heights(8000 + r * 128, 2000, 128, 128, h));
  best('materials(), 128 x 128 block', 16384, (r) => p.materials(8000 + r * 128, 3000, 128, 128, m));
  best('obstacles(), 32 m box, asked before', 2000, () => { for (let k = 0; k < 2000; k++) p.obstacles(-1200 + (k % 50) * 30, -1500 + Math.floor(k / 50) * 30, -1168 + (k % 50) * 30, -1468 + Math.floor(k / 50) * 30); });
  console.log(site, 'microseconds a call:', JSON.stringify(out, null, 1).replace(/\n/g, ' '));
}
