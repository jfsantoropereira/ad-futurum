// Reads a site's terrain files from a folder, for Node: the server and the tools.
// (Kept apart from the rest so that the browser never sees node:fs.)
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTerrainModel } from './index.js';
import { loadSite } from './data.js';
import { hasher } from './version.js';

/** The folder the client is served its copies from, in this same tree. */
export const DATA_DIR = fileURLToPath(new URL('../../client/public/mars', import.meta.url));

export function fileReader(dir = DATA_DIR) {
  return async (name) => {
    try { const b = await readFile(path.join(dir, name)); return { bytes: new Uint8Array(b.buffer, b.byteOffset, b.byteLength) }; }
    catch (e) { return { error: e.code === 'ENOENT' ? 'not found' : e.message }; }
  };
}

// A model per set of files, kept for the life of the process: a server that is
// started again on the same files (the tests do it a hundred times) gets the
// model it had, with what it has already worked out. Safe because a model's
// answers depend on its files alone.
const made = new Map();

/** opts.dir: where the files are (default: this tree's client/public/mars). opts.layout = false: the ground before grading. */
export async function loadTerrainModel(siteId, opts = {}) {
  const data = await loadSite(siteId, fileReader(opts.dir), { layout: opts.layout });
  const hs = hasher().text(siteId);
  for (const [name, bytes] of data.parts) hs.text(name).bytes(bytes);
  for (const problem of data.meta.problems || []) hs.text(problem);
  const key = hs.hex();
  let model = made.get(key);
  if (!model) { model = createTerrainModel(siteId, data); made.set(key, model); }
  return model;
}
