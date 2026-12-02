// A terrain scan: heights and materials on a grid of lattice nodes, as the
// engine sees the ground, at a bounded cost to the server's thread.
//
// The site's own ground is worked out from the terrain provider directly, not
// through the engine's lattice cache: a reader asking for a sparse grid over a
// wide area must not push out the blocks the machines are working in. A dense
// window is worked out in one batched call when the provider has one (the
// shared height model does: one height sample a node instead of five), and a
// sparse grid a node at a time. What is worked out is kept for a while, per
// window, so a reader polling the same place pays for the ground once.
//
// Edits are laid over that from the ground the engine keeps (site.live): a
// lookup per node, and only where a tile has edits. Nothing is planned or
// caught up for a scan.
import { surfaceMaterial } from '../shared/ground.js';
import { MATERIALS } from '../shared/sim/soil.js';
import { LATTICE_M } from '../shared/sim/terrain.js';

// Samples a side on the quarter-metre lattice, and on any wider spacing. A cold
// scan costs the shared height model about 1,200 to 1,400 height samples (a
// dense 33 x 33 window takes 35 x 35 in one pass; a sparse 15 x 15 grid, about
// six for each of its 225 nodes): 2 to 4 ms of the server's thread.
// Those are the public limits; the engine's own callers (tools, tests) may ask for up to 41 a side.
export const SCAN = { max_count: 33, max_sparse_count: 15, min_spacing_m: LATTICE_M, max_spacing_m: 8 };
export const SCAN_ANY = { ...SCAN, max_count: 41, max_sparse_count: 41 };
const WINDOWS = 64;
const material = new Map(MATERIALS.map((name, i) => [name, i]));

/** The grid a request asks for, on the lattice: null if it is out of bounds. */
export function scanGrid(pos, count, spacing, limits = SCAN) {
  if (!Number.isInteger(count) || count < 1 || count > limits.max_count) return null;
  if (!Number.isFinite(spacing) || spacing < limits.min_spacing_m || spacing > limits.max_spacing_m) return null;
  const step = Math.round(spacing / LATTICE_M);
  if (step > 1 && count > limits.max_sparse_count) return null;
  const half = (count - 1) * step / 2;
  const gx0 = Math.round(pos[0] / LATTICE_M - half), gz0 = Math.round(pos[1] / LATTICE_M - half);
  if (!Number.isSafeInteger(gx0) || !Number.isSafeInteger(gz0)) return null;
  return { gx0, gz0, count, step };
}

export function makeScanner(provider) {
  const windows = new Map();
  const names = provider.materials && provider.materialNames;
  const index = names ? names.map((name) => material.get(name)) : null;

  // The site's own ground on the grid: heights (as the lattice holds them) and material indices.
  function virgin({ gx0, gz0, count, step }) {
    const key = gx0 + ',' + gz0 + ',' + count + ',' + step;
    let found = windows.get(key);
    if (found) {
      windows.delete(key);
      windows.set(key, found);
      return found;
    }
    const n = count * count, heights = new Float64Array(n), materials = new Uint8Array(n);
    const span = (count - 1) * step + 1;
    if (index && step <= 2) {
      // One batched pass over the window; a 0.5 m grid takes every other node of it.
      const h = new Float32Array(span * span), m = provider.materials(gx0, gz0, span, span, undefined, h);
      for (let j = 0; j < count; j++) for (let i = 0; i < count; i++) {
        const o = j * step * span + i * step;
        heights[j * count + i] = h[o];
        materials[j * count + i] = index[m[o]];
      }
    } else {
      for (let j = 0; j < count; j++) for (let i = 0; i < count; i++) {
        const x = (gx0 + i * step) * LATTICE_M, z = (gz0 + j * step) * LATTICE_M;
        heights[j * count + i] = provider.heightAt(x, z);
        materials[j * count + i] = material.get(provider.materialAt(x, z));
      }
    }
    found = { heights, materials };
    if (windows.size >= WINDOWS) windows.delete(windows.keys().next().value);
    windows.set(key, found);
    return found;
  }

  /** [[height, material], ...] row by row, from the provider and the edits in `ground`. */
  function cells(grid, ground) {
    const { gx0, gz0, count, step } = grid;
    const { heights, materials } = virgin(grid);
    const x0 = gx0 * LATTICE_M, z0 = gz0 * LATTICE_M, x1 = (gx0 + (count - 1) * step) * LATTICE_M, z1 = (gz0 + (count - 1) * step) * LATTICE_M;
    const edited = ground.editedIn([x0, z0, x1, z1]);
    const out = new Array(count * count);
    for (let j = 0; j < count; j++) for (let i = 0; i < count; i++) {
      const o = j * count + i, base = MATERIALS[materials[o]];
      const cell = edited ? ground.layersAt((gx0 + i * step) * LATTICE_M, (gz0 + j * step) * LATTICE_M) : undefined;
      out[o] = cell ? [heights[o] + cell[0], surfaceMaterial(base, cell)] : [heights[o], base];
    }
    return out;
  }

  return { cells, size: () => windows.size };
}
