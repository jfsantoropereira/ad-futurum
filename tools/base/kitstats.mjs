#!/usr/bin/env node
// Every design the two layouts place, with how often and how many triangles it
// is at full detail and at the reduced detail the base uses for designs placed
// by the hundred. For deciding what to instance and what to stand in for.
//   node tools/base/kitstats.mjs     (server on port 4410)
import { chromium } from 'playwright';
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto('http://localhost:4410/render.html?file=/content/season0/beacon.json&view=iso', { waitUntil: 'load' });
const out = await page.evaluate(async () => {
  const { buildDesignObject } = await import('/src/design/buildMesh.js');
  const res = {};
  for (const site of ['jezero', 'korolev']) {
    const L = await (await fetch(`/content/season0/site-${site}.json`)).json();
    const files = new Map();
    for (const p of L.placements) files.set(p.file, (files.get(p.file) || 0) + 1);
    for (const m of L.machines) files.set(m.file, (files.get(m.file) || 0) + 1);
    for (const [f, n] of files) {
      const d = await (await fetch('/content/season0/' + f)).json();
      const row = res[f] || (res[f] = { name: d.name, kind: d.kind });
      row[site] = n;
      if (row.tris != null) continue;
      for (const detail of [1, 0.35]) {
        const b = buildDesignObject(d, { detail, edges: false });
        let tris = 0, meshes = 0; const mats = new Set();
        b.group.traverse((o) => { if (o.isMesh) { meshes++; mats.add(o.material.uuid); const g = o.geometry; tris += (g.index ? g.index.count : g.attributes.position.count) / 3; } });
        if (detail === 1) { row.tris = Math.round(tris); row.meshes = meshes; row.mats = mats.size; row.lights = b.lights.length; const s = b.box.max.clone().sub(b.box.min); row.size = [s.x, s.y, s.z].map((v) => +v.toFixed(1)).join('x'); row.min = [b.box.min.x, b.box.min.y, b.box.min.z].map((v) => +v.toFixed(1)).join(','); }
        else row.trisLow = Math.round(tris);
      }
    }
  }
  return res;
});
console.table(out);
await browser.close();
