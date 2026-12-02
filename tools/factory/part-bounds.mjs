#!/usr/bin/env node
// Does every drawn part stay inside the box the physics gives it
// (shared/design.js partHalfExtents)? Checks each part type at a few sizes
// and every part of every Season 0 design, in the part's own frame.
//   node tools/factory/part-bounds.mjs          prints overshoots in mm; exit 1 if any > 0.5 mm
import { registerHooks } from 'node:module';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('@shared/')) return next(root + specifier.replace('@shared/', 'shared/'), context);
  return next(specifier, context);
} });
const THREE = await import('three');
const { buildDesignObject } = await import(root + 'client/src/design/buildMesh.js');
const { partHalfExtents, partCenterOffset } = await import(root + 'shared/design.js');

const probes = [
  { type: 'wheel', radius: 0.3, width: 0.2 }, { type: 'wheel', radius: 1.36, width: 0.2 }, { type: 'wheel', radius: 0.12, width: 0.08 },
  { type: 'reactor', power_w: 1000 }, { type: 'reactor', power_w: 10000 }, { type: 'reactor', power_w: 40000 },
  { type: 'battery', chem: 'lfp', size: [0.5, 0.3, 1.2] }, { type: 'battery', chem: 'nmc', size: [0.2, 0.05, 0.2] }, { type: 'battery', radius: 0.1, height: 0.3 },
  { type: 'motor', power_w: 2000 }, { type: 'rotor', radius: 0.6, blades: 4 }, { type: 'scoop', width: 1, depth: 0.15 },
  { type: 'hopper', size: [1, 0.5, 0.8] }, { type: 'solar_panel', size: [2, 1] }, { type: 'computer', size: [0.4, 0.5, 0.3] },
  { type: 'light', radius: 0.08 }, { type: 'starlink' }, { type: 'antenna', radius: 0.5 },
  { type: 'box', size: [1, 1, 1] }, { type: 'wedge', size: [1, 0.5, 1] }, { type: 'cylinder', radius: 0.5, height: 1 },
  { type: 'sphere', radius: 0.5 }, { type: 'hemisphere', radius: 4.5 }, { type: 'capsule', radius: 0.3, height: 1.5 },
  { type: 'tank', radius: 0.3, height: 1.2 },
].map((p) => ({ material: 'aluminum', ...p }));

const dir = fileURLToPath(new URL('content/season0/', root));
const seen = new Set();
for (const f of (await readdir(dir)).filter((f) => f.endsWith('.json') && !f.startsWith('site-')).sort()) {
  const design = JSON.parse(await readFile(dir + f, 'utf8'));
  for (const p of design.parts || []) {
    const q = { ...p, pos: [0, 0, 0], rot: [0, 0, 0] }; delete q.array; delete q.mirror; delete q.stowed;
    const key = JSON.stringify(q);
    if (!seen.has(key)) { seen.add(key); probes.push({ ...q, from: f }); }
  }
}

const worst = new Map();
probes.push({ type: 'hemisphere', material: 'fabric', radius: 4.5 }, { type: 'sphere', material: 'fabric', radius: 2 });
for (const p of probes) for (const opt of [{ edges: true }, { edges: true, detail: 0.3, seams: true }]) {
  const built = buildDesignObject({ name: 'probe', parts: [{ ...p, from: undefined }] }, opt);
  const node = built.nodes[0];
  node.position.set(0, 0, 0); node.rotation.set(0, 0, 0); node.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(node, true);
  const part = built.parts[0];
  const h = partHalfExtents(part), c = partCenterOffset(part);
  const over = [0, 1, 2].map((i) => Math.max(box.max.getComponent(i) - (c[i] + h[i]), (c[i] - h[i]) - box.min.getComponent(i), 0) * 1000);
  const mm = Math.max(...over);
  const label = p.type + (p.from ? ' ' + p.from : ' ' + JSON.stringify(Object.fromEntries(Object.entries(p).filter(([k]) => !['type', 'material'].includes(k)))));
  if (mm > 0.5) worst.set(label + (opt.seams ? ' (low detail, seams)' : ''), over.map((n) => +n.toFixed(1)));
}
for (const [label, over] of worst) console.log('OVER', label, 'mm x,y,z', over.join(', '));
console.log(worst.size ? `${worst.size} parts draw outside their computed box` : `all ${probes.length} parts inside their computed box`);

const build = async (name) => buildDesignObject(JSON.parse(await readFile(dir + name + '.json', 'utf8')));
const mule = await build('hauler');
const hopper = mule.nodes.find((node) => node.userData.part.type === 'hopper');
const rail = mule.nodes.find((node) => node.userData.part.size?.[0] === 3.36 && node.position.z > 0);
const railInside = new THREE.Box3().setFromObject(rail, true).min.z;
const wall = hopper.children.find((node) => node.position.z > 0 && node.geometry?.type === 'BoxGeometry');
const wallInside = new THREE.Box3().setFromObject(wall, true).min.z;
assert.ok(Math.abs(wallInside - railInside + 0.001) < 0.0001, 'Mule hopper wall is 1 mm past the rail face');

const mast = await build('comms-mast');
const pole = mast.parts.find((part) => part.height === 14);
const dish = mast.nodes.find((node) => node.userData.part.type === 'antenna' && node.userData.part.radius === 1.5);
const reflector = dish.children.find((node) => node.geometry?.type === 'LatheGeometry');
const vertices = reflector.geometry.getAttribute('position');
reflector.updateWorldMatrix(true, false);
for (let i = 0; i < vertices.count; i++) {
  const vertex = new THREE.Vector3().fromBufferAttribute(vertices, i).applyMatrix4(reflector.matrixWorld);
  const fraction = (vertex.y - (pole.pos[1] - pole.height / 2)) / pole.height;
  const radius = THREE.MathUtils.lerp(pole.radius, pole.radius_top, fraction);
  assert.ok(Math.hypot(vertex.x - pole.pos[0], vertex.z - pole.pos[2]) > radius, 'Comms reflector clears the pole');
}
console.log('Mule hopper and comms mast clear their adjacent faces');
process.exit(worst.size ? 1 : 0);
