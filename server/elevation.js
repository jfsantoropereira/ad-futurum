// The ground the server's machines stand on: the shared height model
// (shared/terrain), on the same files the browser is served. This is only the
// loader; nothing about the ground is decided here.
import { loadTerrainModel } from '../shared/terrain/node.js';
import { SITES } from './input.js';
import { worldMode } from './world-mode.js';

/**
 * A terrain provider for every site (shared/sim/terrain.js says what one is).
 * `directory` holds the files; left out, they are this tree's own
 * client/public/mars. A site whose files are missing or damaged stops the
 * start-up: a machine must not be planned on a stand-in for the ground.
 */
export async function loadElevation(_root, directory = process.env.MARS_ELEVATION_DIR, mode = worldMode()) {
  // With the engine off nothing stands on the ground, so no grid is read.
  if (mode === 'off') return new Map();
  const providers = await Promise.all(SITES.map(async (site) => {
    const model = await loadTerrainModel(site, { dir: directory || undefined });
    if (model.meta.problems) throw new Error(`terrain data for ${site}: ${model.meta.problems.join('; ')}`);
    return [site, model.provider()];
  }));
  return new Map(providers);
}
