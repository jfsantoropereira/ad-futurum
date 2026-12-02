#!/usr/bin/env node
// SUPERSEDED for Season 0 v2 (gate-2 plan only): see layout2.mjs, works2.mjs, render2.mjs and tools/content/fleet.mjs.
// Manifest, ship loading and power balance for each site.
//   node tools/base/budget.mjs            -> /tmp/adf-r2/maps/budget-<site>.json
import fs from 'node:fs';
import { catalog, loadShips, installed, dispatch, OUT } from './model.mjs';
import { MANIFEST, SEASON0 } from './config.mjs';

const cat = catalog();
fs.mkdirSync(OUT, { recursive: true });
for (const site of Object.keys(MANIFEST)) {
  const man = MANIFEST[site];
  const ships = loadShips(man);
  const totalKg = ships.reduce((a, s) => a + s.mass_kg, 0);
  console.log(`\n== ${site}: ${ships.length} ships, ${(totalKg / 1000).toFixed(1)} t`);
  for (const s of ships) console.log(String(s.n).padStart(2), s.mode.padEnd(7), (s.mass_kg / 1000).toFixed(1).padStart(6), JSON.stringify(s.counts));
  const I = installed(site, man);
  console.log('installed', Object.fromEntries(Object.entries(I).map(([k, v]) => [k, Math.round(v)])));
  const d = dispatch(site, man, { sols: SEASON0.sols_default, launchMs: Date.parse(SEASON0.launch_utc) });
  const J = (x) => (x / 3.6e9).toFixed(0) + ' MWh';
  console.log('dispatch', Object.fromEntries(Object.entries(d.acc).map(([k, v]) => [k, k.startsWith('hours') || k === 'sols' ? v : J(v)])));
  const used = Object.fromEntries(Object.keys(man).map((k) => { const e = cat[k]; return [k, { name: e.name, file: e.file || `${k}.json`, source: e.source, size: e.size, mass_kg: e.mass_kg, shipped_kg: e.shipped_kg, perf: e.perf, power: e.power, cost_J: e.cost_J }]; }));
  for (const k of ['starship', 'landing-pad']) { const e = cat[k]; used[k] = { name: e.name, file: e.file, source: e.source, size: e.size, mass_kg: e.mass_kg, shipped_kg: e.shipped_kg, cost_J: e.cost_J, perf: e.perf }; }
  fs.writeFileSync(`${OUT}/budget-${site}.json`, JSON.stringify({ site, manifest: man, ships, installed: I, catalog: used }, null, 1));
}
