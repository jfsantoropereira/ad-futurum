#!/usr/bin/env node
// Checks every Season 0 design with the game's own physics and prints a table.
//   node tools/content/check.mjs          all designs and both sites, exit 1 on any problem
//   node tools/content/check.mjs --perf   also print size, bay fit, driving, digging and flight numbers
//   node tools/content/check.mjs --md     the table as markdown
// A design fails on any error from computeDesign. A site fails when it names a
// missing design, puts something inside the spawn circle, lets things overlap,
// stands a ship near a habitat, or carries more than five ships can.
import { formatJ, formatMass } from '../../shared/design.js';
import { loadDesigns, loadSites, surveySite, BAY, PACKED, BUILT_ON_SITE, SHIP } from './lib.mjs';

const flags = new Set(process.argv.slice(2));
let failed = 0;
const fail = (msg) => { failed++; console.error('FAIL ' + msg); };

const { designs, problems } = loadDesigns();
problems.forEach(fail);

const rows = Object.values(designs).map(({ slug, stats }) => [slug, stats.name, String(stats.parts_count), formatMass(stats.mass_kg), formatJ(stats.cost_J), stats.warnings.join('; ') || '-']);
const head = ['file', 'name', 'parts', 'mass', 'cost', 'warnings'];
if (flags.has('--md')) {
  console.log(`| ${head.join(' | ')} |\n|---|---|--:|--:|--:|---|`);
  for (const r of rows) console.log(`| ${r.join(' | ')} |`);
} else {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r) => r.map((c, i) => (i >= 2 && i <= 4 ? c.padStart(w[i]) : c.padEnd(w[i]))).join('  ').trimEnd();
  console.log(line(head)); console.log(w.map((n) => '-'.repeat(n)).join('  '));
  for (const r of rows) console.log(line(r));
}

for (const d of Object.values(designs)) {
  if (d.slug.startsWith('starter-') && d.stats.mass_kg >= 500) fail(`${d.file}: a starter must be under 500 kg (${formatMass(d.stats.mass_kg)})`);
  if (d.stats.perf.rotor_thrust_N && !d.stats.perf.can_fly) fail(`${d.file}: has rotors but cannot fly`);
}

if (flags.has('--perf')) {
  console.log('');
  for (const { slug, file, stats: s, fit, shipped_kg } of Object.values(designs)) {
    const p = s.perf, out = [`${s.bbox.size.map((v) => v.toFixed(1)).join(' x ')} m`];
    if (file === SHIP) out.push('the ship');
    else if (file in BUILT_ON_SITE) out.push('built on site');
    else if (file in PACKED) out.push(`ships packed ${PACKED[file].size.join(' x ')} m`);
    else out.push(fit.fits ? `bay ok (${fit.length.toFixed(1)} long, ${(fit.radius * 2).toFixed(1)} across of ${BAY.radius * 2})` : `DOES NOT FIT BAY (${fit.length.toFixed(1)} long, ${(fit.radius * 2).toFixed(1)} across)`);
    if (Math.abs(shipped_kg - s.mass_kg) > 1) out.push(`ships ${formatMass(shipped_kg)}`);
    if (p.wheels) out.push(`${p.top_speed_mps.toFixed(1)} m/s`, `${p.range_km.toFixed(0)} km`);
    if (p.dig) out.push(`dig ${p.dig.width_m} x ${p.dig.usable_depth_m.toFixed(2)} m`);
    if (p.hopper_m3) out.push(`hopper ${p.hopper_m3.toFixed(1)} m3`);
    if (p.rotor_thrust_N) out.push(`thrust ${p.rotor_thrust_N.toFixed(0)} N on ${p.weight_mars_N.toFixed(0)} N`, `can_fly ${p.can_fly}`, `hover ${p.hover_minutes.toFixed(0)} min`);
    if (p.solar_W >= 1000) out.push(`solar ${(p.solar_W / 1000).toFixed(1)} kW`);
    if (p.battery_Wh >= 1000) out.push(`battery ${(p.battery_Wh / 1000).toFixed(1)} kWh`);
    if (p.compute_W >= 1000) out.push(`compute ${(p.compute_W / 1000).toFixed(1)} kW`);
    if (p.tank_contents_kg) out.push(Object.entries(p.tank_contents_kg).map(([k, v]) => `${k} ${formatMass(v)}`).join(', '));
    console.log(`${slug.padEnd(18)} ${out.join(', ')}`);
  }
}

const { sites, problems: siteProblems } = loadSites();
siteProblems.forEach(fail);
for (const [f, site] of Object.entries(sites)) {
  const s = surveySite(site, designs);
  s.problems.forEach((p) => fail(`${f}: ${p}`));
  if (s.loads.left.length) fail(`${f}: ${s.loads.left.length} items left over after loading five ships`);
  console.log(`\n${f}: ${s.placements} placements, ${s.ships} ships, cargo ${formatMass(s.cargo_kg)} of ${formatMass(5 * BAY.payload)}, ship loads ${s.loads.ships.map((x) => (x.kg / 1000).toFixed(0)).join(' / ')} t, nearest thing to origin ${s.near.toFixed(0)} m, farthest ${s.far.toFixed(0)} m, ship to habitat ${s.ship_to_habitat.toFixed(0)} m`);
}
if (!Object.keys(sites).length) console.log('\nno site layouts yet');

if (failed) { console.error(`\n${failed} problem${failed > 1 ? 's' : ''}`); process.exit(1); }
