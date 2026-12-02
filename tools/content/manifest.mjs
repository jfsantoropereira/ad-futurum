#!/usr/bin/env node
// Writes content/season0/MANIFEST.md from the designs and site layouts, so
// the numbers in it are always the ones the physics gives.
//   node tools/content/manifest.mjs
import fs from 'node:fs';
import path from 'node:path';
import { formatJ, formatMass } from '../../shared/design.js';
import { dir, loadDesigns, loadSites, surveySite, BAY, PACKED, BUILT_ON_SITE, SHIP } from './lib.mjs';

const { designs } = loadDesigns();
const { sites } = loadSites();
const t = (kg) => (kg / 1000).toFixed(kg < 10000 ? 2 : 1);
const SITE_NAMES = { 'site-jezero.json': 'Jezero', 'site-korolev.json': 'Korolev (Framheim)' };
const CHARACTER = {
  'site-jezero.json': 'Sunny all year and rich in minerals. Fourteen solar arrays in two ranks, two regolith plants fed from a quarry to the north, two data centres. Water is scarce here, so one propellant plant and a single pair of tanks. The five ships came down on bare ground in an arc to the east; the two pads were sintered afterwards for the ships still to come.',
  'site-korolev.json': 'Built beside the ice dome for a winter of five dark months. Two rigs melt ice on the northern edge, two propellant plants turn it into oxygen and methane, and a farm of six tank sets holds the winter\'s energy. Six battery banks, sixteen upright solar towers for a sun that circles low, and lamps along every path and round the open ground. The five ships stand in a line to the west.',
};

function fitText(it) {
  if (it.file in BUILT_ON_SITE) return `built on site: ${BUILT_ON_SITE[it.file]}`;
  if (it.file in PACKED) { const p = PACKED[it.file]; return `packed ${p.size.join(' x ')} m (${p.note})`; }
  return `as drawn: ${it.fit.length.toFixed(1)} m long, ${(it.fit.radius * 2).toFixed(1)} m across`;
}

let md = `# Season 0 manifest

Ten Starships left for Mars before the game opened: five to Jezero crater,
five to Korolev crater. This is what they carried and what stands at each
site now. Every item is a design in this folder, in format \`adf/0\`, and
every number below comes from \`computeDesign()\`.

Written by \`node tools/content/manifest.mjs\`. Do not edit by hand.

## Rules used

- One ship lands ${BAY.payload / 1000} t. Its bay is ${BAY.radius * 2} m across and ${BAY.height} m tall.
- **Shipped mass** is the design's mass without what was made on Mars: tank
  contents (water, oxygen, methane) and parts of sintered regolith (footings,
  ballast).
- **Bay fit** is tested on the design as drawn: stood on each of its three
  axes, it must be no longer than the bay and fit inside the bay's circle.
  Two designs are too wide as drawn and travel folded; their packed sizes are
  declared in \`tools/content/lib.mjs\` and listed here.
- Not cargo: the ships themselves, and the landing pads, which were sintered
  in place from local regolith.
- Ships are loaded by mass only (heaviest item first, into the lightest
  ship). Stowage inside the bay is not worked out.

`;

for (const [f, site] of Object.entries(sites)) {
  const s = surveySite(site, designs);
  const cargo = s.items.filter((it) => !(it.file in BUILT_ON_SITE)).sort((a, b) => b.shipped_kg * b.qty - a.shipped_kg * a.qty);
  const local = s.items.filter((it) => it.file in BUILT_ON_SITE);
  md += `## ${SITE_NAMES[f] || f}\n\n${CHARACTER[f] || ''}\n\n`;
  md += `| item | design | qty | each, t | total, t | bay |\n|---|---|--:|--:|--:|---|\n`;
  for (const it of cargo) md += `| ${it.stats.name} | \`${it.file}\` | ${it.qty} | ${t(it.shipped_kg)} | ${t(it.shipped_kg * it.qty)} | ${fitText(it)} |\n`;
  md += `| **Cargo** | | **${cargo.reduce((a, it) => a + it.qty, 0)}** | | **${t(s.cargo_kg)}** | of ${(5 * BAY.payload) / 1000} t in five ships |\n\n`;
  const heaviest = cargo.reduce((a, it) => (it.shipped_kg > a.shipped_kg ? it : a));
  md += `Heaviest single item: ${heaviest.stats.name}, ${t(heaviest.shipped_kg)} t. The ${t(5 * BAY.payload - s.cargo_kg)} t left over was food, spares, tools and cabling, which are not modelled as designs.\n\n`;
  md += `| ship | load, t | carried |\n|---|--:|---|\n`;
  const ships = site.placements.filter((p) => p.file === SHIP);
  s.loads.ships.forEach((sh, i) => { md += `| ${ships[i]?.name || `Ship ${i + 1}`} | ${t(sh.kg)} | ${[...sh.items].map(([n, q]) => (q > 1 ? `${q} x ${n}` : n)).join(', ')} |\n`; });
  md += '\n';

  // what the base adds up to
  const sum = { solar: 0, battery: 0, compute: 0, tanks: {} };
  for (const it of s.items) {
    const p = it.stats.perf;
    if (it.stats.kind !== 'vehicle') { sum.solar += (p.solar_W || 0) * it.qty; sum.battery += (p.battery_Wh || 0) * it.qty; sum.compute += (p.compute_W || 0) * it.qty; }
    for (const [k, v] of Object.entries(p.tank_contents_kg || {})) sum.tanks[k] = (sum.tanks[k] || 0) + v * it.qty;
  }
  md += `Fixed plant: ${(sum.solar / 1000).toFixed(0)} kW of solar at clear noon, ${(sum.battery / 1e6).toFixed(1)} MWh of batteries, ${(sum.compute / 1000).toFixed(0)} kW of compute. `;
  md += `In the tanks today, all made on Mars: ${Object.entries(sum.tanks).map(([k, v]) => `${formatMass(v)} of ${k}`).join(', ')}.`;
  if (sum.tanks.methane) md += ` The methane alone holds ${formatJ(sum.tanks.methane * 55e6)}.`;
  md += '\n\n';
  md += `Not cargo: ${s.ships} x Starship (${t(designs[SHIP].stats.mass_kg)} t each, dry)`;
  for (const it of local) md += `; ${it.qty} x ${it.stats.name} (${t(it.stats.mass_kg)} t of regolith each, ${formatJ(it.stats.cost_J)} to sinter)`;
  md += '.\n\n';
  md += `Layout: ${s.placements} placements, nothing nearer than ${Math.floor(s.near)} m to the origin (the clear ground where test vehicles spawn), nothing farther than ${Math.ceil(s.far)} m, nearest ship to a habitat ${Math.floor(s.ship_to_habitat)} m.\n\n`;
}

md += `## Site layout files

\`site-jezero.json\` and \`site-korolev.json\` hold \`{ "placements": [{ "file", "pos": [x, z], "rot_y", "name" }] }\`.
Origin at the site centre, +X east, +Z south, metres. \`rot_y\` is in degrees,
counter-clockwise seen from above; at 0 a design's +X (its front) points
east. Designs stand on the ground at y = 0. The landing pad is the one design
that reaches below it (6 cm), with its top 12 cm above, so the terrain
under a pad should be flat.

## All designs

`;
md += `| file | name | kind | parts | mass | cost | size, m |\n|---|---|---|--:|--:|--:|---|\n`;
for (const d of Object.values(designs)) md += `| \`${d.file}\` | ${d.stats.name} | ${d.stats.kind} | ${d.stats.parts_count} | ${formatMass(d.stats.mass_kg)} | ${formatJ(d.stats.cost_J)} | ${d.stats.bbox.size.map((v) => v.toFixed(1)).join(' x ')} |\n`;

md += `\n## Vehicles\n\n| file | name | mass | top speed | range | digs | carries | flies |\n|---|---|--:|--:|--:|---|---|---|\n`;
for (const d of Object.values(designs)) {
  const p = d.stats.perf;
  if (!p.wheels && !p.rotor_thrust_N) continue;
  md += `| \`${d.file}\` | ${d.stats.name} | ${formatMass(d.stats.mass_kg)} | ${p.wheels ? p.top_speed_mps.toFixed(0) + ' m/s' : '-'} | ${p.wheels ? p.range_km.toFixed(0) + ' km' : '-'} | ${p.dig ? `${p.dig.width_m} m wide, ${p.dig.usable_depth_m.toFixed(2)} m deep` : '-'} | ${p.hopper_kg ? formatMass(p.hopper_kg) : '-'} | ${p.rotor_thrust_N ? `${p.rotor_thrust_N.toFixed(0)} N thrust on ${p.weight_mars_N.toFixed(0)} N, ${p.hover_minutes.toFixed(0)} min hover` : '-'} |\n`;
}
md += `\nThe four \`starter-\` designs are for new players to try on the test range: all under 500 kg.\n`;

fs.writeFileSync(path.join(dir, 'MANIFEST.md'), md);
console.log('wrote MANIFEST.md');
