#!/usr/bin/env node
// A top-down map of what the ground is made of, as the shared terrain model
// tells the engine: one PNG a site, the wide country beside the country round
// the bases, with the share of each material and what the planned districts
// stand on.
//   node tools/mars/materials.mjs [jezero|korolev|both] [--out /tmp/adf-r2/height] [--px 1100]
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { loadTerrainModel } from '../../shared/terrain/node.js';
import { MATERIALS } from '../../shared/terrain/index.js';

const args = process.argv.slice(2), opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const which = args[0] && !args[0].startsWith('--') ? args[0] : 'both';
const outDir = opt('out', '/tmp/adf-r2/height'), PX = Number(opt('px', 1100));
await mkdir(outDir, { recursive: true });
const COLOR = { dust: [233, 196, 150], loose: [214, 140, 74], regolith: [172, 100, 70], ice_cemented: [112, 138, 170], rock: [78, 62, 60], ice: [236, 246, 250], graded: [250, 220, 40] };
const LABEL = { dust: 'dust (drift)', loose: 'loose (dune sand, talus, rubble)', regolith: 'regolith (crusted)', ice_cemented: 'ice-cemented ground', rock: 'rock', ice: 'ice (the dome)', graded: 'graded (layout pads)' };

async function panel(model, cx, cz, span) {
  const f = model.field, m = span / PX, rgb = Buffer.alloc(PX * PX * 3), count = new Array(MATERIALS.length).fill(0);
  const cell = Math.max(0.25, m), e = Math.max(1, m);
  for (let j = 0; j < PX; j++) for (let i = 0; i < PX; i++) {
    const x = cx - span / 2 + (i + 0.5) * m, z = cz - span / 2 + (j + 0.5) * m;
    const code = model.materialCode(Math.round(x * 4), Math.round(z * 4));
    count[code]++;
    // A little relief under the colours, lit from the north-west, so the map can be read against the land.
    const h = f.H(x, z, cell), sx = (f.H(x + e, z, cell) - h) / e, sz = (f.H(x, z + e, cell) - h) / e;
    const shade = Math.max(0.55, Math.min(1.18, 1 + 1.6 * (-sx * 0.7 - sz * 0.7)));
    const c = COLOR[MATERIALS[code]], o = (j * PX + i) * 3;
    for (let k = 0; k < 3; k++) rgb[o + k] = Math.max(0, Math.min(255, Math.round(c[k] * shade)));
  }
  return { rgb, count, m, cx, cz, span };
}
const poly = (pts) => pts.map((p) => p.join(',')).join(' ');
function marks(model, P, site2) {
  const X = (x) => ((x - (P.cx - P.span / 2)) / P.m).toFixed(1), Z = (z) => ((z - (P.cz - P.span / 2)) / P.m).toFixed(1);
  let s = '';
  for (const fl of model.field.cfg.flats) s += `<rect x="${X(fl.x - fl.hx)}" y="${Z(fl.z - fl.hz)}" width="${(2 * fl.hx / P.m).toFixed(1)}" height="${(2 * fl.hz / P.m).toFixed(1)}" fill="none" stroke="#111" stroke-width="1.5" stroke-dasharray="6 4"/>`;
  for (const b of model.field.cfg.buttes) s += `<circle cx="${X(b.x)}" cy="${Z(b.z)}" r="${Math.max(3, b.r / P.m).toFixed(1)}" fill="none" stroke="#111" stroke-width="1"/>`;
  for (const a of site2?.areas || []) if (a.polygon) s += `<polygon points="${poly(a.polygon.map(([x, z]) => [X(x), Z(z)]))}" fill="none" stroke="#0a3d91" stroke-width="1.5"/>`;
  s += `<path d="M ${X(-60)} ${Z(0)} L ${X(60)} ${Z(0)} M ${X(0)} ${Z(-60)} L ${X(0)} ${Z(60)}" stroke="#111" stroke-width="2"/>`;
  // Scale bar.
  const bar = [100, 200, 500, 1000, 2000, 5000].find((v) => v / P.m > 120) || 10000;
  s += `<rect x="14" y="${PX - 44}" width="${(bar / P.m + 150).toFixed(0)}" height="32" fill="#fff" opacity="0.85"/><rect x="24" y="${PX - 26}" width="${(bar / P.m).toFixed(1)}" height="5" fill="#111"/><text x="${(bar / P.m + 34).toFixed(0)}" y="${PX - 19}" font-family="monospace" font-size="15" fill="#111">${bar >= 1000 ? bar / 1000 + ' km' : bar + ' m'}</text>`;
  s += `<rect x="14" y="12" width="${PX - 28}" height="30" fill="#fff" opacity="0.85"/><text x="24" y="33" font-family="monospace" font-size="16" fill="#111">${P.title}</text>`;
  return s;
}

for (const site of which === 'both' ? ['jezero', 'korolev'] : [which]) {
  const t0 = performance.now();
  const model = await loadTerrainModel(site);
  let site2 = null;
  // The site's plan, for its areas: whichever of the two files holds them.
  for (const name of [`site-${site}.json`, `site-${site}.v2.json`]) {
    try { const j = JSON.parse(await readFile(new URL(`../../content/season0/${name}`, import.meta.url), 'utf8')); if (j.areas?.length) { site2 = j; break; } } catch { /* next */ }
  }
  // The near panel takes in the first base, the ground kept for building and the planned districts.
  const pts = [[0, 0], ...model.field.cfg.flats.flatMap((f) => [[f.x - f.hx, f.z - f.hz], [f.x + f.hx, f.z + f.hz]]), ...(site2?.areas || []).filter((a) => a.kind === 'district').flatMap((a) => a.polygon)];
  const x0 = Math.min(...pts.map((p) => p[0])), x1 = Math.max(...pts.map((p) => p[0])), z0 = Math.min(...pts.map((p) => p[1])), z1 = Math.max(...pts.map((p) => p[1]));
  const nearSpan = Math.ceil((Math.max(x1 - x0, z1 - z0) + 700) / 100) * 100;
  const near = await panel(model, Math.round((x0 + x1) / 2), Math.round((z0 + z1) / 2), nearSpan);
  near.title = `${site}: ${(nearSpan / 1000).toFixed(1)} km across, ${near.m.toFixed(2)} m a pixel. Cross: site origin. Dashed: ground kept for building. Blue: the site's areas.`;
  const wide = await panel(model, 0, 0, 24000);
  wide.title = `${site}: 24 km across, ${wide.m.toFixed(1)} m a pixel. North up, east right. Terrain ${model.version}`;
  const LEG = 60 + 28 * MATERIALS.length, W = PX * 2 + 12, Hh = PX + LEG;
  const share = (P, code) => (100 * P.count[code] / (PX * PX)).toFixed(1).padStart(5);
  let legend = '';
  MATERIALS.forEach((name, i) => {
    const y = PX + 44 + i * 28;
    legend += `<rect x="20" y="${y - 15}" width="34" height="19" fill="rgb(${COLOR[name]})" stroke="#111"/><text x="66" y="${y}" font-family="monospace" font-size="16" fill="#111">${LABEL[name].padEnd(34)} wide ${share(wide, i)} %    near ${share(near, i)} %</text>`;
  });
  legend += `<text x="20" y="${PX + 22}" font-family="monospace" font-size="16" fill="#111">What the shared model tells the engine the ground is made of (materialAt), from the fields the surface shader paints with.</text>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${Hh}"><defs><clipPath id="p"><rect width="${PX}" height="${PX}"/></clipPath></defs><g clip-path="url(#p)">${marks(model, wide, site2)}</g><g transform="translate(${PX + 12} 0)"><g clip-path="url(#p)">${marks(model, near, site2)}</g></g>${legend}</svg>`;
  const file = path.join(outDir, `${site}-materials.png`);
  await sharp({ create: { width: W, height: Hh, channels: 3, background: '#ffffff' } })
    .composite([{ input: wide.rgb, raw: { width: PX, height: PX, channels: 3 }, left: 0, top: 0 }, { input: near.rgb, raw: { width: PX, height: PX, channels: 3 }, left: PX + 12, top: 0 }, { input: Buffer.from(svg), left: 0, top: 0 }])
    .png().toFile(file);
  console.log(`${site}: ${file} (${((performance.now() - t0) / 1000).toFixed(0)} s)`);
  console.log('  wide (24 km): ' + MATERIALS.map((n, i) => `${n} ${share(wide, i).trim()}%`).join(', '));
  console.log(`  near (${(nearSpan / 1000).toFixed(1)} km): ` + MATERIALS.map((n, i) => `${n} ${share(near, i).trim()}%`).join(', '));
  // What each planned area stands on, sampled every 2 m.
  for (const a of site2?.areas || []) {
    if (!a.polygon) continue;
    const xs = a.polygon.map((p) => p[0]), zs = a.polygon.map((p) => p[1]), c = new Array(MATERIALS.length).fill(0);
    const inside = (x, z) => { let inn = false; for (let i = 0, j = a.polygon.length - 1; i < a.polygon.length; j = i++) { const [xi, zi] = a.polygon[i], [xj, zj] = a.polygon[j]; if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inn = !inn; } return inn; };
    let n = 0;
    const step = Math.max(2, Math.sqrt((Math.max(...xs) - Math.min(...xs)) * (Math.max(...zs) - Math.min(...zs)) / 4000));
    for (let z = Math.min(...zs); z <= Math.max(...zs); z += step) for (let x = Math.min(...xs); x <= Math.max(...xs); x += step) if (inside(x, z)) { c[model.materialCode(Math.round(x * 4), Math.round(z * 4))]++; n++; }
    if (n) console.log(`  area ${a.id} (${a.kind}): ` + MATERIALS.map((nm, i) => (c[i] ? `${nm} ${(100 * c[i] / n).toFixed(0)}%` : '')).filter(Boolean).join(', '));
  }
}
