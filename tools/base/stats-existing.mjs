// Stats of every Season 0 design under the cargo-v2 computeDesign.
import fs from 'node:fs';
import { computeDesign } from '/tmp/adf-r2/cargo/shared/design.js';
const dir = new URL('../../content/season0/', import.meta.url).pathname;
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('site-')).sort()) {
  const d = JSON.parse(fs.readFileSync(dir + f, 'utf8'));
  const s = computeDesign(d);
  if (!s.ok) { console.log(f, 'ERR', s.errors); continue; }
  const p = s.perf;
  const fl = Object.values(p.tank_contents_kg || {}).reduce((a, b) => a + b, 0);
  const reg = s.parts.filter((q) => d.parts[q.index].material === 'regolith').reduce((a, q) => a + q.mass_kg, 0);
  console.log(f.padEnd(24), 'mass', (s.mass_kg/1000).toFixed(2), 'ship', ((s.mass_kg-fl-reg)/1000).toFixed(2), 'size', s.bbox.size.map(n=>n.toFixed(1)).join('x'),
    'hull', ['x','y','z'].map(k=>s.hull[k].toFixed(2)).join('/'),
    p.battery_Wh?'bat '+(p.battery_Wh/1000).toFixed(0)+'kWh':'', p.solar_W?'sol '+(p.solar_W/1000).toFixed(1)+'kW':'', p.compute_W?'cmp '+(p.compute_W/1000).toFixed(1)+'kW':'',
    p.drive_W?'drv '+(p.drive_W/1000).toFixed(1)+'kW v'+p.top_speed_mps.toFixed(1)+' rng'+p.range_km.toFixed(0):'',
    p.dig?`dig w${p.dig.width_m} d${p.dig.usable_depth_m.toFixed(2)} F${(p.dig.force_N/1000).toFixed(1)}kN T${(p.dig.traction_N/1000).toFixed(1)}`:'',
    p.hopper_m3?'hop '+p.hopper_m3.toFixed(2)+'m3':'', JSON.stringify(s.counts), s.warnings.length? 'W:'+s.warnings.join('|'):'');
}
