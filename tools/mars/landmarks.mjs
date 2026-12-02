#!/usr/bin/env node
// Where each named landmark stands and how far its foot reaches, and for
// Korolev how far the gate rock keeps from the base plan's industry district
// (x 1144..1460, z -450..-178). Run after moving a landmark.
//   node tools/mars/landmarks.mjs
import { readFile } from 'node:fs/promises';
const root = new URL('../../', import.meta.url);
globalThis.fetch = async (path) => { try { return new Response(await readFile(new URL(`client/public${path}`, root))); } catch { return new Response(null, { status: 404 }); } };
const { createTerrain } = await import('../../client/src/scenes/mars/terrain.js');
const RECT = { x0: 1144, x1: 1460, z0: -450, z1: -178 };
for (const site of ['jezero', 'korolev']) {
  const t = await createTerrain(site), F = t._field;
  t.features.forEach((f, i) => {
    let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9, top = 0, near = 1e9, ice = -1e9;
    for (let dz = -400; dz <= 400; dz += 1) for (let dx = -400; dx <= 400; dx += 1) {
      const x = f.x + dx, z = f.z + dz, h = F.landmarkAt(i, x, z);
      if (h <= 0.01) continue;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); top = Math.max(top, h);
      near = Math.min(near, Math.hypot(Math.max(RECT.x0 - x, 0, x - RECT.x1), Math.max(RECT.z0 - z, 0, z - RECT.z1)));
      if (site === 'korolev' && (dx % 8 === 0) && (dz % 8 === 0)) ice = Math.max(ice, t.iceDistance(x, z));
    }
    const flat = t.flats.map((fl) => Math.hypot(Math.max(fl.x - fl.hx - x1, 0, x0 - fl.x - fl.hx), Math.max(fl.z - fl.hz - z1, 0, z0 - fl.z - fl.hz)).toFixed(0)).join(',');
    console.log(`${site} ${f.name}: centre (${f.x}, ${f.z}), foot x ${x0}..${x1}, z ${z0}..${z1}, ${top.toFixed(1)} m high, ${Math.hypot(f.x, f.z).toFixed(0)} m from the origin, ${flat} m from the building ground` +
      (site === 'korolev' ? `, ${near.toFixed(0)} m from the industry district, nearest the ice ${(-ice).toFixed(0)} m` : ''));
  });
  t.dispose();
}
