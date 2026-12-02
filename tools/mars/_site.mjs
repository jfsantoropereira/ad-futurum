// Loads a site's terrain and base without a browser, the way tools/light/drive.mjs does.
//   pads: false     do not hand the base's pads to the terrain (only matters at a site with no layout file)
//   layout: false   the ground before grading: the terrain is made without the site's layout file
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
const root = new URL('../../', import.meta.url);
export async function loadSite(site, { pads = true, layout, terrainPath = 'client/src/scenes/mars/terrain.js' } = {}) {
  const hooks = registerHooks({ resolve(name, context, next) { return next(name.startsWith('@shared/') ? new URL(name.slice(1), root).href : name, context); } });
  const { createTerrain } = await import(new URL(terrainPath, root).href);
  const { loadBase } = await import(new URL('client/src/scenes/mars/base.js', root).href);
  hooks.deregister();
  const fetch0 = globalThis.fetch;
  globalThis.fetch = async (path) => { try { return new Response(await readFile(new URL(String(path).startsWith('/mars/') ? `client/public${path}` : String(path).slice(1), root))); } catch { return new Response(null, { status: 404 }); } };
  try {
    const terrain = await createTerrain(site, { layout });
    const base = await loadBase(site, { terrain, session: { get: async () => null } });
    if (pads) terrain.setPads(base.pads);
    return { terrain, base };
  } finally { globalThis.fetch = fetch0; }
}
