#!/usr/bin/env node
// Pictures of Season 0 designs, deployed and stowed, through /render.html.
// render.html draws one state only, so the stowed picture is sent as an
// inline design built from expandParts(design, 'stowed'), standing on an
// 8 m pallet deck (drawn grey, picture only) when it fits one.
//   node tools/content/render2.mjs <base-url> <out-dir> [file.json ...] [--views iso,side] [--sheet sheet.png]
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { computeDesign, expandParts } from '../../shared/design.js';
import { PALLET } from '../../shared/constants.js';
import { dir } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const pos = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
const [base, out, ...files] = pos;
const views = opt('views', 'iso,side').split(',');
const sheet = opt('sheet', null);
const size = Number(opt('px', 520));
fs.mkdirSync(out, { recursive: true });
const list = files.length ? files : fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('site-')).sort();

/** The stowed state as a plain design, on a pallet deck when it is pallet cargo. */
function stowedDesign(design, stats) {
  const parts = expandParts(design, 'stowed').map((p) => {
    const q = { ...p };
    delete q.index; delete q.mirrored; delete q.stowed;
    if (design.parts[p.index]?.stowed?.size) { q.type = 'box'; q.size = design.parts[p.index].stowed.size; }
    return q;
  });
  const b = stats.states.stowed.bbox;
  const deck = { type: 'cylinder', radius: PALLET.diameter_m / 2, height: PALLET.deck_thickness_m, material: 'aluminum', color: '#9a9ea6',
    pos: [(b.min[0] + b.max[0]) / 2, b.min[1] - PALLET.deck_thickness_m / 2, (b.min[2] + b.max[2]) / 2] };
  return { format: 'adf/0', name: design.name + ' (stowed)', kind: design.kind, parts: [deck, ...parts] };
}

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: size, height: size } });
const shots = [];
for (const f of list) {
  const design = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const stats = computeDesign(design);
  if (!stats.ok) { console.log('INVALID', f, stats.errors); continue; }
  const states = [['deployed', null]];
  if (stats.states) states.push(['stowed', stowedDesign(design, stats)]);
  for (const [state, inline] of states) for (const view of views) {
    const png = path.join(out, `${f.replace('.json', '')}.${state}.${view}.png`);
    const src = inline ? `json=${encodeURIComponent(Buffer.from(JSON.stringify(inline)).toString('base64'))}` : `file=/content/season0/${f}`;
    await page.goto(`${base}/render.html?${src}&view=${view}`);
    await page.waitForFunction(() => window.__ready === true, null, { timeout: 90000 });
    const err = await page.evaluate(() => window.__error);
    if (err) { console.log('ERROR', f, state, err); continue; }
    await page.waitForTimeout(100);
    await page.screenshot({ path: png });
    shots.push({ f, name: design.name, state, view, png, stats });
  }
  console.log('rendered', f);
}
await browser.close();

if (sheet) {
  // One row per design: deployed views then stowed views, labelled.
  const cell = 260, label = 34;
  const rows = [...new Set(shots.map((s) => s.f))];
  const cols = views.length * 2;
  const W = cols * cell, H = rows.length * (cell + label);
  const comps = [];
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="IBM Plex Mono, monospace" font-size="13">`;
  rows.forEach((f, r) => {
    const y = r * (cell + label);
    const s0 = shots.find((s) => s.f === f);
    const st = s0.stats, sz = (st.states?.stowed ?? st).bbox.size;
    svg += `<text x="6" y="${y + 15}" fill="#222">${s0.name.toUpperCase()}  ${(st.mass_kg / 1000).toFixed(2)} t  packs ${sz.map((v) => v.toFixed(2)).join(' x ')} m</text>`;
    svg += `<text x="6" y="${y + 30}" fill="#777">${f}</text>`;
    for (const s of shots.filter((s) => s.f === f)) {
      const c = (s.state === 'deployed' ? 0 : views.length) + views.indexOf(s.view);
      comps.push({ file: s.png, left: c * cell, top: y + label });
      svg += `<text x="${c * cell + 6}" y="${y + label + 14}" fill="#555">${s.state} ${s.view}</text>`;
    }
  });
  svg += '</svg>';
  const inputs = await Promise.all(comps.map(async (c) => ({ input: await sharp(c.file).resize(cell, cell).toBuffer(), left: c.left, top: c.top })));
  await sharp({ create: { width: W, height: H, channels: 3, background: '#f4efe6' } })
    .composite([...inputs, { input: Buffer.from(svg), left: 0, top: 0 }]).png().toFile(sheet);
  console.log('sheet', sheet);
}
