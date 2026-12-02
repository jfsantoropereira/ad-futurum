// What tools/mars/equal.mjs runs inside a browser: the shared terrain model on
// the site's files, asked the fixed questions of shared/terrain/probe.js.
import { createTerrainModel, loadSite, fetchReader } from '../../shared/terrain/index.js';
import { probe, probeMath, digest } from '../../shared/terrain/probe.js';
import { mulberry32 } from '../../shared/terrain/noise.js';

const b64 = (a) => { const u8 = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };

/** The engine's own Math on the same kind of arguments: what the model would have stood on. */
export function engineMath() {
  const out = [], rnd = mulberry32(20261126);
  for (let i = 0; i < 4000; i++) {
    const a = (rnd() - 0.5) * 2 * (i % 4 === 0 ? 60000 : i % 4 === 1 ? 40 : 3), b = (rnd() - 0.5) * 2 * (i % 3 === 0 ? 900 : 2), u = rnd(), e = 1 + 3.2 * rnd();
    out.push(Math.sin(a), Math.cos(a), Math.atan(b), Math.atan2(a, b), Math.hypot(a, b), Math.pow(u, e), Math.pow(u, 1.7), Math.pow(u, 4));
  }
  return Float64Array.from(out);
}

export async function run(base, sites) {
  const out = { agent: typeof navigator === 'object' ? navigator.userAgent : 'node', math: b64(probeMath()), engineMath: b64(engineMath()), sites: {} };
  for (const site of sites) {
    const model = createTerrainModel(site, await loadSite(site, fetchReader(base)));
    const set = probe(model);
    out.sites[site] = { version: model.version, digest: set.digest, problems: model.meta.problems || null };
    for (const k of ['heights', 'materials', 'raw', 'stones', 'between']) out.sites[site][k] = b64(set[k]);
  }
  return out;
}
export { digest };
