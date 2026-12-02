#!/usr/bin/env node
// Gives every placement and machine of the Season 0 site files its ground
// height y: the shared height model (shared/terrain) with the site's worked
// ground, read under the middle of the thing. Nothing else: the scene works
// out a machine's or a small thing's tilt on sloping ground itself.
//   node tools/base/heights.mjs [jezero] [korolev]
// Run after tools/mars/layout.mjs has written client/public/mars/<site>-layout.json
// from the same site file, then run that once more: it does not read y, but it
// records the site file's hash (the ground it writes is the same).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTerrainModel } from '../../shared/terrain/node.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTENT = path.resolve(here, '../../content/season0');
const r3 = (v) => Math.round(v * 1000) / 1000;
for (const site of process.argv.slice(2).length ? process.argv.slice(2) : ['jezero', 'korolev']) {
  const file = path.join(CONTENT, `site-${site}.json`);
  const V = JSON.parse(fs.readFileSync(file, 'utf8'));
  const model = await loadTerrainModel(site);
  let n = 0;
  for (const p of [...V.placements, ...(V.machines || [])]) { p.y = r3(model.heightAt(p.pos[0], p.pos[1])); n++; }
  delete V.terrain_version;
  fs.writeFileSync(file, JSON.stringify(V, null, 1) + '\n');
  console.log(`${site}: ${n} heights from terrain ${model.version}`);
}
