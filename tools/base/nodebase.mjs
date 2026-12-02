#!/usr/bin/env node
// Loads each site's terrain and base in Node, with no browser, and prints how
// long the base took and how many pads and things it has. The same loading the
// range comparison in server/test/world.test.js and tools/mars/layout.mjs do.
//   node tools/base/nodebase.mjs
import { registerHooks } from 'node:module';
import { readFile } from 'node:fs/promises';
const root = new URL('../../', import.meta.url);
registerHooks({ resolve(name, context, next) { return next(name.startsWith('@shared/') ? new URL(name.slice(1), root).href : name, context); } });
const { createTerrain } = await import(new URL('client/src/scenes/mars/terrain.js', root));
const { loadBase } = await import(new URL('client/src/scenes/mars/base.js', root));
const fetch0 = globalThis.fetch;
globalThis.fetch = async (path) => new Response(await readFile(new URL(path.startsWith('/mars/') ? 'client/public' + path : path.slice(1), root)));
for (const site of ['korolev', 'jezero']) {
  let t = performance.now();
  const terrain = await createTerrain(site);
  console.log(site, 'terrain', Math.round(performance.now() - t)); t = performance.now();
  const base = await loadBase(site, { terrain });
  console.log(site, 'base', Math.round(performance.now() - t), 'ms', base?.pads.length, 'pads', base?.placements.length, 'things', JSON.stringify(base?.timing || {}));
}
globalThis.fetch = fetch0;
