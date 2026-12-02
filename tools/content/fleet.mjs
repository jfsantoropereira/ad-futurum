#!/usr/bin/env node
// Loads the Season 0 founder fleet: 20 cargo Starships per site, packed with
// the game's own packer (shared/packer.js, the code players' ships use) from
// the real design files. Counts come from tools/base/config.mjs (MANIFEST).
//   node tools/content/fleet.mjs            -> <OUT_DIR>/fleet-<site>.json and content/season0/MANIFEST.md
//   node tools/content/fleet.mjs --quiet
// Each cargo item is built the way the server builds it (server/storage.js
// putStats + server/game.js loadCargo): mass and cost from computeDesign, the
// stowed bounding box, hull and hull offsets. Every pallet is then re-packed
// in one call, exactly as a ship's slot is packed when a player loads it.
import fs from 'node:fs';
import path from 'node:path';
import { computeDesign, formatJ } from '../../shared/design.js';
import { packLoad, PALLET_LOAD, cargoHullOffsets, pieceCount } from '../../shared/packer.js';
import { STARSHIP, PALLET } from '../../shared/constants.js';
import { MANIFEST, SEASON0, SPARES, OUT_DIR } from '../base/config.mjs';
import { dir } from './lib.mjs';

export const OUT = OUT_DIR;
const quiet = process.argv.includes('--quiet');
const log = (...a) => { if (!quiet) console.log(...a); };

/** A cargo row as the server makes it from a saved design. */
export function cargoItem(file) {
  const design = JSON.parse(fs.readFileSync(path.join(dir, file + '.json'), 'utf8'));
  const stats = computeDesign(design);
  if (!stats.ok) throw new Error(`${file}: ${stats.errors.join('; ')}`);
  const stowed = stats.states?.stowed ?? stats;
  const center = stowed.bbox.min.map((min, i) => min + stowed.bbox.size[i] / 2);
  const local_kg = stats.parts.filter((p) => design.parts[p.index].material === 'regolith').reduce((a, p) => a + p.mass_kg, 0);
  return {
    design_id: file, name: stats.name, mass_kg: stats.mass_kg, cost_J: stats.cost_J, parts_count: stats.parts_count,
    size: stowed.bbox.size, center, hull: stowed.hull, hullOffsets: cargoHullOffsets(design, stowed),
    // not used by the packer: for the report
    local_kg, stats,
  };
}
const row = (item, qty) => ({ ...item, qty });
const fits = (rows) => packLoad(rows, PALLET_LOAD).failures.length === 0;
const massOf = (rows) => rows.reduce((a, r) => a + r.qty * r.mass_kg, 0);

// Pallets are dealt to ships by kind, round-robin, so every ship carries a
// slice of each system: one failed landing costs a slice, not a system.
const ORDER = ['handler', 'carrier', 'grader', 'excavator', 'hauler', 'cable-layer', 'paver', 'depot', 'power-hub', 'cable-reel',
  'reactor-unit', 'battery-bank', 'data-centre', 'regolith-intake', 'regolith-kiln', 'regolith-condenser', 'feed-bin',
  'prop-electrolyser', 'prop-sabatier', 'prop-liquefier', 'tank-lox', 'tank-ch4', 'fold-array'];

export function loadFleet(site, manifest = MANIFEST[site]) {
  const items = Object.fromEntries(Object.keys(manifest).map((k) => [k, cargoItem(k)]));
  // 1. Most pieces a pallet takes of each design alone.
  const per = {};
  for (const [k, it] of Object.entries(items)) {
    let q = 0;
    while (q < PALLET.max_pieces && massOf([row(it, q + 1)]) <= PALLET.payload_kg && fits([row(it, q + 1)])) q++;
    if (!q) throw new Error(`${k} does not fit a pallet`);
    per[k] = q;
  }
  // 2. Full pallets of one design, then the remainders first-fit (heaviest
  //    first) into any pallet with room, checked by the packer each time.
  const pallets = [];
  const left = {};
  for (const [k, q] of Object.entries(manifest)) {
    const full = Math.floor(q / per[k]);
    for (let i = 0; i < full; i++) pallets.push([row(items[k], per[k])]);
    left[k] = q - full * per[k];
  }
  const units = Object.entries(left).flatMap(([k, q]) => Array.from({ length: q }, () => k))
    .sort((a, b) => items[b].mass_kg - items[a].mass_kg);
  for (const k of units) {
    let placed = false;
    for (const p of pallets) {
      if (massOf(p) + items[k].mass_kg > PALLET.payload_kg || pieceCount(p) >= PALLET.max_pieces) continue;
      const next = p.map((r) => ({ ...r }));
      const hit = next.find((r) => r.design_id === k);
      if (hit) hit.qty++; else next.push(row(items[k], 1));
      if (fits(next)) { p.length = 0; p.push(...next); placed = true; break; }
    }
    if (!placed) pallets.push([row(items[k], 1)]);
  }
  // 3. Deal to ships.
  const kind = (p) => ORDER.indexOf([...p].sort((a, b) => b.mass_kg * b.qty - a.mass_kg * a.qty)[0].design_id);
  pallets.sort((a, b) => kind(a) - kind(b) || massOf(b) - massOf(a));
  const nShips = Math.max(SEASON0.ships, Math.ceil(pallets.length / PALLET.count));
  const ships = Array.from({ length: nShips }, (_, i) => ({ n: i + 1, pallets: [] }));
  let s = 0;
  for (const p of pallets) {
    while (ships[s % nShips].pallets.length >= PALLET.count) s++;
    ships[s % nShips].pallets.push(p); s++;
  }
  // heaviest pallet at the bottom (slot 0); pack each slot once more for its placements
  const out = ships.map((ship) => {
    const loads = ship.pallets.sort((a, b) => massOf(b) - massOf(a)).map((p, slot) => {
      const { placements, failures } = packLoad(p, PALLET_LOAD);
      return {
        slot, mass_kg: massOf(p), cost_J: p.reduce((a, r) => a + r.qty * r.cost_J, 0), fits: failures.length === 0,
        local_kg: p.reduce((a, r) => a + r.qty * r.local_kg, 0),
        items: p.map((r) => ({ file: r.design_id + '.json', name: r.name, qty: r.qty, mass_kg: r.mass_kg })),
        placements: placements.map((pl) => ({ file: pl.design_id + '.json', pos: pl.pos.map((v) => +v.toFixed(3)), rot_y: pl.rot_y, tilt: pl.tilt })),
      };
    });
    return {
      n: ship.n, mode: 'pallets', pallets: loads,
      mass_kg: loads.reduce((a, l) => a + l.mass_kg, 0), cost_J: loads.reduce((a, l) => a + l.cost_J, 0),
      pieces: loads.reduce((a, l) => a + l.items.reduce((b, r) => b + r.qty, 0), 0),
      fits: loads.every((l) => l.fits) && loads.length <= PALLET.count,
    };
  });
  return { site, manifest, per_pallet: per, pallets: pallets.length, ships: out, items };
}

function problems(fleet) {
  const out = [];
  if (fleet.ships.length > SEASON0.ships) out.push(`${fleet.ships.length} ships needed, ${SEASON0.ships} flew`);
  for (const s of fleet.ships) {
    if (!s.fits) out.push(`ship ${s.n}: a pallet does not pack`);
    if (s.mass_kg + s.pallets.length * PALLET.deck_mass_kg > STARSHIP.payload_kg + 1e-6) out.push(`ship ${s.n}: over payload`);
    if (s.pieces > STARSHIP.max_pieces) out.push(`ship ${s.n}: over ${STARSHIP.max_pieces} pieces`);
    for (const l of s.pallets) if (l.mass_kg > PALLET.payload_kg + 1e-6) out.push(`ship ${s.n} slot ${l.slot}: over pallet payload`);
  }
  const loaded = {};
  for (const s of fleet.ships) for (const l of s.pallets) for (const r of l.items) loaded[r.file.replace('.json', '')] = (loaded[r.file.replace('.json', '')] || 0) + r.qty;
  for (const [k, q] of Object.entries(fleet.manifest)) if (loaded[k] !== q) out.push(`${k}: ${loaded[k] || 0} loaded of ${q}`);
  return out;
}
export { problems as fleetProblems };

const t = (kg) => (kg / 1000).toFixed(1);

function markdown(fleets, notes) {
  const L = [];
  L.push('# Season 0 manifest', '',
    'Forty cargo Starships, twenty to Jezero and twenty to Korolev, landed about 120 sols before the game opened on',
    `26 November 2026 (landing date: ${SEASON0.landing_utc.slice(0, 10)}, set in \`tools/base/config.mjs\`). They carried a robotic`,
    'precursor base: no crew, no habitats. Every item is a design in this folder (format `adf/0`), every number below comes',
    'from `computeDesign()`, and every load was packed by `shared/packer.js`, the code that packs players\' ships.', '',
    'Written by `node tools/content/fleet.mjs`. Do not edit by hand.', '',
    '## Rules used', '',
    `- A ship lands ${STARSHIP.payload_kg / 1000} t. Every founder ship flew in pallet mode: six ${PALLET.diameter_m} m pallets, each with ${PALLET.load_height_m.toFixed(2)} m of load height and ${(PALLET.payload_kg / 1000).toFixed(2)} t of cargo on a ${(PALLET.deck_mass_kg / 1000).toFixed(2)} t deck, at most ${PALLET.max_pieces} pieces.`,
    '- No full-bay load was needed. The old plants and tanks were re-cut into pallet modules; anything taller than a pallet folds (its `stowed` state).',
    '- Masses are the packer\'s: the whole design. A few designs carry blocks of sintered regolith (ballast, counterweights, footings) that were cast on Mars; the manifest still counts them, so the loads are conservative. Tanks ship empty.',
    '- Pallets are dealt to ships by kind, round-robin, so each ship carries a slice of every system.', '');
  L.push('## Designs', '', '| design | file | mass, t | packs as, m | per pallet | one line |', '|---|---|--:|---|--:|---|');
  const all = {};
  for (const f of fleets) for (const [k, it] of Object.entries(f.items)) all[k] = { it, per: f.per_pallet[k] };
  for (const [k, { it, per }] of Object.entries(all).sort((a, b) => a[1].it.name.localeCompare(b[1].it.name))) {
    L.push(`| ${it.name} | \`${k}.json\` | ${(it.mass_kg / 1000).toFixed(2)}${it.local_kg > 1 ? ` (${(it.local_kg / 1000).toFixed(2)} cast on Mars)` : ''} | ${it.size.map((v) => v.toFixed(2)).join(' x ')} | ${per} | ${notes[k] || ''} |`);
  }
  L.push('');
  for (const f of fleets) {
    const T = f.site[0].toUpperCase() + f.site.slice(1);
    const mass = f.ships.reduce((a, s) => a + s.mass_kg, 0), cost = f.ships.reduce((a, s) => a + s.cost_J, 0);
    L.push(`## ${T}`, '');
    L.push(`${f.ships.length} ships, ${f.pallets} pallets, ${t(mass)} t of cargo (${t(mass + f.pallets * PALLET.deck_mass_kg)} t with decks, of ${f.ships.length * STARSHIP.payload_kg / 1000} t possible), cargo cost ${formatJ(cost)}.`, '');
    L.push('| item | count |', '|---|--:|');
    for (const [k, q] of Object.entries(f.manifest)) L.push(`| ${f.items[k].name} | ${q}${SPARES[f.site]?.[k] ? ` (${SPARES[f.site][k]} spare)` : ''} |`);
    const sp = Object.entries(SPARES[f.site] || {});
    if (sp.length) L.push('', `Spares, flown and kept in the storage row, not installed: ${sp.map(([k, q]) => `${q} ${f.items[k].name.toLowerCase()}${q > 1 ? 's' : ''}`).join(', ')}.`);
    L.push('', '| ship | pallets, bottom to top | cargo t |', '|--:|---|--:|');
    for (const s of f.ships) {
      L.push(`| ${s.n} | ${s.pallets.map((l) => l.items.map((r) => `${r.qty > 1 ? r.qty + ' ' : ''}${r.name}`).join(' + ')).join(' / ')} | ${t(s.mass_kg)} |`);
    }
    L.push('');
  }
  return L.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const notes = JSON.parse(fs.readFileSync(new URL('./notes-v2.json', import.meta.url), 'utf8'));
  Object.assign(notes, {
    'battery-bank': 'LFP bank, 1.64 MWh, with switchgear; roof fins fold flat to ship.',
    excavator: 'Badger: six-wheel digger with a 2.5 m bucket and a 3.5 m3 hopper; sensor mast folds to ship.',
    hauler: 'Mule: six-wheel hauler with a 9.7 m3 bin.',
    'pathfinder-rover': 'Mole 1: small survey rover with a 1.2 m blade.',
    scout: 'Swift: light scout rover.',
  });
  const fleets = [];
  let bad = 0;
  for (const site of Object.keys(MANIFEST)) {
    const t0 = Date.now();
    const f = loadFleet(site);
    fleets.push(f);
    const p = problems(f);
    p.forEach((m) => { bad++; console.error(`FAIL ${site}: ${m}`); });
    const strip = { ...f, items: Object.fromEntries(Object.entries(f.items).map(([k, it]) => [k, { name: it.name, mass_kg: it.mass_kg, cost_J: it.cost_J, size: it.size, local_kg: it.local_kg, per_pallet: f.per_pallet[k] }])) };
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(`${OUT}/fleet-${site}.json`, JSON.stringify(strip, null, 1));
    log(`${site}: ${f.ships.length} ships, ${f.pallets} pallets, ${(f.ships.reduce((a, s) => a + s.mass_kg, 0) / 1000).toFixed(1)} t, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    log('  per pallet', JSON.stringify(f.per_pallet));
    for (const s of f.ships) log(`  ship ${String(s.n).padStart(2)} ${t(s.mass_kg).padStart(5)} t  ${s.pallets.map((l) => l.items.map((r) => `${r.qty}x${r.file.replace('.json', '')}`).join('+')).join(' | ')}`);
  }
  fs.writeFileSync(path.join(dir, 'MANIFEST.md'), markdown(fleets, notes) + '\n');
  if (bad) process.exit(1);
}
