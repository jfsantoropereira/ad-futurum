// Ground profile along a line: node tools/light/profile.mjs site x z headingDeg length [step]
import { readFile } from 'node:fs/promises';
const root = new URL('../../', import.meta.url);
const { createTerrain } = await import(new URL('client/src/scenes/mars/terrain.js', root).href);
const [site, x, z, deg, len, step = 0.5] = process.argv.slice(2);
const fetch0 = globalThis.fetch;
globalThis.fetch = async (path) => new Response(await readFile(new URL(path.startsWith('/mars/') ? `client/public${path}` : path.slice(1), root)));
const terrain = await createTerrain(site);
globalThis.fetch = fetch0;
const a = Number(deg) * Math.PI / 180, dx = Math.cos(a), dz = -Math.sin(a);
let out = [];
for (let s = 0; s <= Number(len); s += Number(step)) out.push(terrain.heightAt(Number(x) + dx * s, Number(z) + dz * s).toFixed(2));
console.log(out.join(' '));
