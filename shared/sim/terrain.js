// The one way the engine reads the ground a site was born with.
//
// A terrain provider is a plain object:
//
//   name, version   strings. A site stores both; a site whose stored pair
//                   differs from the loaded one refuses to start, because every
//                   stored ground edit is a difference from this surface.
//   bounds          [x0, z0, x1, z1] in site metres: where heightAt and
//                   materialAt are defined. Machines are kept inside.
//   heightAt(x, z)  metres above the site datum. Pure: the same answer for the
//                   same point in every process, for as long as `version` holds.
//   materialAt(x, z) one of MATERIALS in soil.js. Pure in the same way.
//   lat, lon        degrees, for the sun.
// and may also offer, for callers that want many answers at once:
//   heights(gx0, gz0, nx, nz, out?)     Float32Array of node heights, row-major
//   materials(gx0, gz0, nx, nz, out?)   Uint8Array of indices into materialNames
//   obstacles(x0, z0, x1, z1, minRadius?)   stones a vehicle cannot drive over that
//                   reach into the box: [{ x, y, z, radius }]
//   iceAt(x, z)     true exactly where materialAt(x, z) is 'ice', for much less work
//   minerals        a mineral map (shared/terrain/minerals.js): sampleAt(x, z, depth_m, material)
//                   says what the ground is made of by mineral. Not part of the version.
// The sites' provider is the shared height model (shared/terrain): the same
// function, to the bit, that the browser draws.
//
// Nothing else in the engine reads terrain: world.js wraps a provider with
// lattice() and hands that to createGround(), and every height and material
// any planner or reader sees comes through it.
//
// The engine only ever asks at lattice nodes, a quarter of a metre apart, and
// asks again and again for the same ones (a machine's lanes, a viewer's
// scans). lattice() keeps what it has asked in blocks, so a provider may take
// microseconds a call without the engine noticing.
import { MATERIALS } from './soil.js';

export const LATTICE_M = 0.25;
const BLOCK = 32;
const DEFAULT_BOUNDS = [-100000, -100000, 100000, 100000];

/** Check a provider and fill in what may be left out. Throws on one that cannot be used. */
export function terrainProvider(provider) {
  if (!provider || typeof provider.heightAt !== 'function') throw new Error('terrain provider: heightAt(x, z) is required');
  const materialAt = provider.materialAt ?? (() => 'regolith');
  if (typeof materialAt !== 'function') throw new Error('terrain provider: materialAt must be a function');
  const bounds = provider.bounds ?? DEFAULT_BOUNDS;
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite) || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) {
    throw new Error('terrain provider: bounds must be [x0, z0, x1, z1]');
  }
  const sample = materialAt((bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2);
  if (!MATERIALS.includes(sample)) throw new Error('terrain provider: unknown material ' + sample);
  if (!Number.isFinite(provider.heightAt((bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2))) throw new Error('terrain provider: heightAt must return a number');
  const extras = {};
  for (const name of ['heights', 'materials', 'obstacles', 'iceAt']) if (typeof provider[name] === 'function') extras[name] = provider[name];
  if (extras.materials) extras.materialNames = provider.materialNames;
  if (provider.minerals && typeof provider.minerals === 'object' && typeof provider.minerals.sampleAt === 'function') extras.minerals = provider.minerals;
  return {
    name: String(provider.name ?? 'custom'), version: String(provider.version ?? 'unknown'), bounds,
    heightAt: provider.heightAt, materialAt, lat: provider.lat ?? 0, lon: provider.lon ?? 0, ...extras,
  };
}

/**
 * Heights and materials at lattice nodes, remembered in blocks of 32 x 32.
 * `node(gx, gz)` and `material(gx, gz)` take integer lattice indices. At most
 * `blocks` blocks are kept; the least recently made go first.
 */
export function lattice(provider, { blocks = 4096 } = {}) {
  const { heightAt, materialAt } = provider;
  const cache = new Map();
  let lastKey = NaN, last = null;
  function block(bx, bz) {
    const key = (bx + 32768) * 65536 + bz + 32768;
    if (key === lastKey) return last;
    let found = cache.get(key);
    if (!found) {
      if (cache.size >= blocks) cache.delete(cache.keys().next().value);
      found = { heights: new Float64Array(BLOCK * BLOCK).fill(NaN), materials: new Uint8Array(BLOCK * BLOCK) };
      cache.set(key, found);
    }
    lastKey = key;
    last = found;
    return found;
  }
  function node(gx, gz) {
    const bx = Math.floor(gx / BLOCK), bz = Math.floor(gz / BLOCK);
    const b = block(bx, bz), o = (gz - bz * BLOCK) * BLOCK + gx - bx * BLOCK;
    let y = b.heights[o];
    if (y !== y) y = b.heights[o] = heightAt(gx * LATTICE_M, gz * LATTICE_M);
    return y;
  }
  function material(gx, gz) {
    const bx = Math.floor(gx / BLOCK), bz = Math.floor(gz / BLOCK);
    const b = block(bx, bz), o = (gz - bz * BLOCK) * BLOCK + gx - bx * BLOCK;
    let m = b.materials[o];
    if (!m) {
      const index = MATERIALS.indexOf(materialAt(gx * LATTICE_M, gz * LATTICE_M));
      if (index < 0) throw new Error('terrain provider: unknown material');
      m = b.materials[o] = index + 1;
    }
    return MATERIALS[m - 1];
  }
  return { node, material, provider, size: () => cache.size };
}

/**
 * A provider for tests and tools: a plane, optionally with one material in a
 * rectangle and another outside it.
 *   testTerrain({ slope: [0.08, 0] })              rises 8% to the east
 *   testTerrain({ material: 'dust' })
 *   testTerrain({ patches: [{ rect: [0, 0, 10, 10], material: 'rock' }] })
 *   testTerrain({ height: (x, z) => ... })         any pure function
 */
export function testTerrain({ slope = [0, 0], level = 0, material = 'regolith', patches = [], height, name = 'test', version, lat = 18, lon = 77, bounds } = {}) {
  const heightAt = height ?? ((x, z) => level + slope[0] * x + slope[1] * z);
  const materialAt = (x, z) => {
    for (const patch of patches) {
      const [x0, z0, x1, z1] = patch.rect;
      if (x >= x0 && x <= x1 && z >= z0 && z <= z1) return patch.material;
    }
    return material;
  };
  return { name, version: version ?? 'plane:' + JSON.stringify([slope, level, material, patches, height ? String(height) : null]),
    heightAt, materialAt, lat, lon, ...(bounds && { bounds }) };
}
