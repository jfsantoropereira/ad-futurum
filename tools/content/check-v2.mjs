#!/usr/bin/env node
// Checks Season 0 base v2: designs, ship loads, the v2 site layouts against
// the terrain, and their links. Exit 1 on any failure.
//   node tools/content/check-v2.mjs [--quiet]
// Designs: every file in content/season0 passes computeDesign; v2 designs have
//   no warnings; anything that ships fits an 8 m pallet in its stowed state.
// Ships: each pallet re-packed by shared/packer.js within its limits, six per
//   ship, twenty ships, payload and pieces; counts match the manifest.
// Placements: slope under each footprint (graded ground counts as graded),
//   150 m from the ice, outside every reactor's 200 m keep-out unless it is
//   part of the reactor field, no overlaps, every placement inside a founder area
//   but the fleet field's (its pads, beacons and ships stand on open ground,
//   which plots are registered on: docs/ECONOMY.md, slice 2).
// Landing (content/landing/<site>.json): every plot a landing gives lies wholly
//   on open ground, off the ice; the fleet spots it is chosen from are off the ice.
// Links: shapes as server/season0.js accepts them; roads meet roads or areas;
//   every consumer is cabled to the main hub; the cable reels carry the
//   conductor the cables need. A road may end at the fleet field's pads and beacons.
// Town (base 4): the avenue no longer than 450 m; per district, footprints
//   plus marked working areas cover a third or more of the graded floor; every
//   building stands on a pad the layout lists, and where two pads' banks meet
//   their surfaces meet (no step); propellant tanks 20 m from anything
//   else; a carrier and a handler at each of the three ships shown unloading;
//   every placement and machine carries its ground height y.
// Ground: nothing dug, graded, trenched or sintered on ice or ice-cemented
//   ground, and no more rock under it than the plains' scattered outcrops.
// Ground audit (roadaudit.mjs): every road's centre and edges, every junction and
//   every machine's programmed route driven over the final ground at 10 cm: no
//   grade over 12 in 100 over a metre (a machine's own limit off the roads), no step.
import fs from 'node:fs';
import path from 'node:path';
import { computeDesign } from '../../shared/design.js';
import { packLoad, PALLET_LOAD, cargoHullOffsets } from '../../shared/packer.js';
import { STARSHIP, PALLET } from '../../shared/constants.js';
import { MATERIALS } from '../../shared/materials.js';
import { parseAreas, AREA_KINDS } from '../../server/world-land.js';
// The engine's own check of a program: the shared one and the world's own steps (build, a dig's escape).
import { validateWorldProgram as validateProgram } from '../../server/world-program.js';
import { dir, footprint, overlaps } from './lib.mjs';
import { ground, inPoly, polyDist, ROCK_SPECKS, sampleStep } from '../base/ground.mjs';
import { MANIFEST, SEASON0, SPARES, installed } from '../base/config.mjs';
import { density, footprint as footPoly } from '../base/density.mjs';
import { TOWN } from '../base/town.mjs';
import { loadFleet } from './fleet.mjs';
import { auditGround, ROAD_GRADE_LIMIT, STEP_M } from './roadaudit.mjs';

const quiet = process.argv.includes('--quiet');
const FLEET_FIELD = 'fleet-field';                 // the district of the founder's fleet: pads, beacons, ships
const FLEET_ROAD_END_M = 50;                      // a road ending this near a fleet-field placement serves it
let failed = 0, checked = 0;
const fail = (m) => { failed++; console.error('FAIL ' + m); };
const ok = (cond, m) => { checked++; if (!cond) fail(m); };
const log = (...a) => { if (!quiet) console.log(...a); };
const notes = JSON.parse(fs.readFileSync(new URL('./notes-v2.json', import.meta.url), 'utf8'));

// ---------------------------------------------------------------- designs
const designs = {};
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('site-')).sort()) {
  const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const s = computeDesign(d);
  ok(s.ok, `${f}: ${s.errors?.join('; ')}`);
  if (!s.ok) continue;
  designs[f] = { d, s };
  const key = f.replace('.json', '');
  if (key in notes) ok(!s.warnings.length, `${f}: warnings ${s.warnings.join('; ')}`);
}
const cargoItem = (f, qty) => {
  const { d, s } = designs[f], st = s.states?.stowed ?? s;
  return { design_id: f, qty, mass_kg: s.mass_kg, cost_J: s.cost_J, parts_count: s.parts_count, size: st.bbox.size,
    center: st.bbox.min.map((m, i) => m + st.bbox.size[i] / 2), hull: st.hull, hullOffsets: cargoHullOffsets(d, st) };
};
const shipped = new Set(Object.values(MANIFEST).flatMap((m) => Object.keys(m)).map((k) => k + '.json'));
for (const f of shipped) ok(designs[f] && packLoad([cargoItem(f, 1)], PALLET_LOAD).failures.length === 0, `${f}: does not fit one pallet stowed`);
log(`designs: ${Object.keys(designs).length} valid, ${shipped.size} shipped, each fits a pallet`);

// ---------------------------------------------------------------- sites
const keepOut = 200, iceSetback = 150;
for (const site of Object.keys(MANIFEST)) {
  const V = JSON.parse(fs.readFileSync(path.join(dir, `site-${site}.json`), 'utf8'));
  // (the ships as the packer loads them from the manifest now, not a file some earlier run left: tools/content/fleet.mjs)
  const fleet = loadFleet(site);
  const tag = (m) => `${site}: ${m}`;

  // ships
  ok(fleet.ships.length === SEASON0.ships, tag(`${fleet.ships.length} ships loaded, ${SEASON0.ships} flew`));
  const loaded = {};
  for (const sh of fleet.ships) {
    ok(sh.pallets.length <= PALLET.count, tag(`ship ${sh.n} has ${sh.pallets.length} pallets`));
    let kg = 0, pieces = 0;
    for (const l of sh.pallets) {
      const rows = l.items.map((r) => cargoItem(r.file, r.qty));
      const res = packLoad(rows, PALLET_LOAD);
      ok(res.failures.length === 0, tag(`ship ${sh.n} slot ${l.slot}: ${res.failures.map((x) => x.reason).join(',')}`));
      const m = rows.reduce((a, r) => a + r.qty * r.mass_kg, 0);
      ok(m <= PALLET.payload_kg + 1e-6, tag(`ship ${sh.n} slot ${l.slot}: ${m.toFixed(0)} kg over the pallet payload`));
      kg += m + PALLET.deck_mass_kg; pieces += rows.reduce((a, r) => a + r.qty, 0);
      for (const r of l.items) loaded[r.file] = (loaded[r.file] || 0) + r.qty;
    }
    ok(kg <= STARSHIP.payload_kg + 1e-6, tag(`ship ${sh.n}: ${kg.toFixed(0)} kg over payload`));
    ok(pieces <= STARSHIP.max_pieces, tag(`ship ${sh.n}: ${pieces} pieces`));
  }
  for (const [k, q] of Object.entries(MANIFEST[site])) ok(loaded[k + '.json'] === q, tag(`${k}: ${loaded[k + '.json'] || 0} loaded of ${q}`));

  // everything shipped is on site: placed (spares in the storage row), or a machine
  const placedN = {}, machineN = {}, spareN = {};
  for (const p of V.placements) { placedN[p.file] = (placedN[p.file] || 0) + 1; if (p.stored === 'spare') spareN[p.file] = (spareN[p.file] || 0) + 1; }
  for (const m of V.machines) machineN[m.file] = (machineN[m.file] || 0) + 1;
  for (const [k, q] of Object.entries(MANIFEST[site])) {
    ok((placedN[k + '.json'] || 0) + (machineN[k + '.json'] || 0) === q, tag(`${k}: ${q} shipped, ${(placedN[k + '.json'] || 0) + (machineN[k + '.json'] || 0)} on site`));
    ok((spareN[k + '.json'] || 0) === (SPARES[site]?.[k] || 0) || k === 'cable-reel' && (spareN[k + '.json'] || 0) === (SPARES[site]?.[k] || 0), tag(`${k}: ${spareN[k + '.json'] || 0} kept as spares, ${SPARES[site]?.[k] || 0} meant`));
  }
  ok(V.placements.filter((p) => p.file === 'pallet-stack.json').reduce((a, p) => a + (p.decks || 10), 0) === fleet.pallets, tag(`pallet decks in the yard do not add up to the ${fleet.pallets} pallets landed`));
  ok((placedN['starship.json'] || 0) === SEASON0.ships, tag(`${placedN['starship.json'] || 0} ships placed`));

  // API shapes
  const keyRe = /^[a-z0-9][a-z0-9_-]{0,63}$/;
  const keys = new Set();
  for (const p of V.placements) {
    ok(typeof p.file === 'string' && designs[p.file], tag(`placement ${p.key}: unknown design ${p.file}`));
    ok(p.key === undefined || (keyRe.test(p.key) && !keys.has(p.key)), tag(`placement key ${p.key}`));
    keys.add(p.key);
    ok(Array.isArray(p.pos) && p.pos.length === 2 && p.pos.every(Number.isFinite) && Number.isFinite(p.rot_y), tag(`placement ${p.key}: pos or rot_y`));
  }
  const byKey = Object.fromEntries(V.placements.map((p) => [p.key, p]));
  const ids = new Set();
  for (const l of V.links) {
    ok(keyRe.test(l.id) && !ids.has(l.id), tag(`link id ${l.id}`)); ids.add(l.id);
    ok(l.type === 'road' || l.type === 'cable', tag(`link ${l.id} type`));
    ok(Number.isFinite(l.width_m) && l.width_m > 0 && l.width_m <= (l.type === 'road' ? 100 : 1), tag(`link ${l.id} width`));
    ok(l.points.length >= 2 && l.points.length <= 1000, tag(`link ${l.id} points`));
    l.points.forEach((q, i) => ok(Array.isArray(q) ? q.length === 2 && q.every(Number.isFinite) : (i === 0 || i === l.points.length - 1) && byKey[q.placement], tag(`link ${l.id} point ${i}`)));
    if (l.type === 'cable') {
      const c = l.conductor;
      ok(c && ['copper', 'aluminum'].includes(c.material) && c.area_mm2 > 0 && c.area_mm2 <= 100000, tag(`cable ${l.id} conductor`));
      ok(l.width_m >= 2 * Math.sqrt(c.area_mm2 / Math.PI) / 1000, tag(`cable ${l.id} narrower than its conductor`));
    } else ok(l.conductor === undefined, tag(`road ${l.id} has a conductor`));
  }
  let areas = [];
  try { areas = parseAreas(V.areas, site); } catch (e) { fail(tag(`areas: ${e.message}`)); }
  ok(V.areas.every((a) => AREA_KINDS.includes(a.kind)), tag('area kinds'));
  for (const m of V.machines) {
    ok(keyRe.test(m.key) && designs[m.file] && m.pos.every(Number.isFinite) && typeof m.job === 'string', tag(`machine ${m.key}`));
    if (m.program !== undefined) ok(!validateProgram(m.program), tag(`machine ${m.key} program`));
  }

  // terrain
  const g = await ground(site);
  const polys = V.areas.map((a) => a.polygon);
  const inArea = (p) => polys.some((poly) => inPoly(p, poly));
  const gradedAt = (p) => V.graded.find((gr) => ['district_floor', 'platform', 'plaza', 'sintered_floor', 'apron', 'reactor_pit', 'pad'].includes(gr.kind) && inPoly(p, gr.polygon));
  const reactors = V.placements.filter((p) => p.file === 'reactor-unit.json');
  const feet = [];
  const maxSlope = { 'fold-array.json': 10, 'starship.json': 8, 'beacon.json': 15, 'lamp-post.json': 10 };
  let worst = { slope: 0 };
  for (const p of V.placements) {
    const { s } = designs[p.file];
    const f = { ...footprint(p, s), pl: p };
    feet.push(f);
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, 0]].map(([a, b]) => [f.x + a * f.hx * Math.cos(f.a) + b * f.hz * Math.sin(f.a), f.z - a * f.hx * Math.sin(f.a) + b * f.hz * Math.cos(f.a)]);
    // ice and butte feet
    ok(corners.every(([x, z]) => g.ice(x, z) <= -iceSetback), tag(`${p.key} within ${iceSetback} m of the ice`));
    ok(corners.every(([x, z]) => g.landmark(x, z) <= 0.01), tag(`${p.key} stands on a butte's foot`));
    // inside a founder area
    ok(inArea([f.x, f.z]) || p.district === FLEET_FIELD, tag(`${p.key} is outside every founder area`));
    // keep-out
    if (p.file !== 'reactor-unit.json') for (const r of reactors) ok(Math.hypot(r.pos[0] - f.x, r.pos[1] - f.z) - f.r >= keepOut, tag(`${p.key} inside ${r.key}'s ${keepOut} m keep-out`));
    // slope: on graded ground the plane's fall, else the ground under the footprint
    const gr = gradedAt([f.x, f.z]);
    let slope;
    if (gr) slope = Math.atan(Math.hypot(...(gr.plane?.grad || [0, 0]))) * 180 / Math.PI;
    else {
      const hs = corners.map(([x, z]) => g.h(x, z, 2)), span = Math.max(2 * Math.max(f.hx, f.hz), 2);
      slope = Math.atan((Math.max(...hs) - Math.min(...hs)) / span) * 180 / Math.PI;
    }
    if (slope > worst.slope) worst = { slope, key: p.key, graded: !!gr };
    ok(slope <= (maxSlope[p.file] ?? 5), tag(`${p.key}: ${slope.toFixed(1)} deg under it${gr ? ` (graded ${gr.id})` : ''}`));
  }
  // overlaps (a ship may stand on a pad; decks are flat)
  feet.sort((a, b) => a.x - a.r - (b.x - b.r));
  for (let i = 0; i < feet.length; i++) for (let j = i + 1; j < feet.length && feet[j].x - feet[j].r <= feet[i].x + feet[i].r; j++) {
    const a = feet[i], b = feet[j];
    if (Math.hypot(a.x - b.x, a.z - b.z) >= a.r + b.r) continue;
    const pad = [a.pl.file, b.pl.file].includes('landing-pad.json') && [a.pl.file, b.pl.file].includes('starship.json');
    // modules of one plant bolt together: the feed bin's conveyor head stands over the intake hopper
    const sameGroup = a.pl.group && a.pl.group === b.pl.group;
    ok(pad || sameGroup || !overlaps(a, b), tag(`${a.pl.key} and ${b.pl.key} overlap`));
  }
  // graded ground and areas off the ice
  for (const gr of V.graded) ok(gr.polygon.every(([x, z]) => g.ice(x, z) <= -iceSetback), tag(`graded ${gr.id} within ${iceSetback} m of the ice`));
  for (const a of V.areas) ok(a.polygon.every(([x, z]) => g.ice(x, z) <= -iceSetback), tag(`area ${a.id} reaches within ${iceSetback} m of the ice`));
  for (const s of V.landing.fleet_spots) ok(g.ice(s[0], s[1]) <= -iceSetback, tag(`fleet spot ${s} within ${iceSetback} m of the ice`));
  // The plots ships land on: open ground, wholly (no founder area reaches into the square), off the ice.
  const landing = JSON.parse(fs.readFileSync(new URL(`../../content/landing/${site}.json`, import.meta.url), 'utf8'));
  for (const s of landing.spots) {
    const [x, z] = s.pos, h = landing.plot_side_m / 2;
    const square = [[x - h, z - h], [x + h, z - h], [x + h, z + h], [x - h, z + h]];
    const touches = V.areas.find((a) => [...square, [x, z]].some((q) => inPoly(q, a.polygon)) || a.polygon.some(([px, pz]) => px > x - h && px < x + h && pz > z - h && pz < z + h));
    ok(!touches, tag(`landing spot ${s.id} reaches into area ${touches?.id}`));
    ok(square.every(([px, pz]) => g.ice(px, pz) <= -iceSetback), tag(`landing spot ${s.id} within ${iceSetback} m of the ice`));
  }

  // roads meet: each end on another road or inside an area
  const roads = V.links.filter((l) => l.type === 'road');
  const onRoad = (p, self) => roads.some((r) => r !== self && r.points.some((q, i) => i && segD(p, r.points[i - 1], q) <= r.width_m / 2 + 12));
  // (The fleet field is open ground now: the road out to it ends at its pads and beacons, not in an area.)
  const atFleet = (p) => V.placements.some((q) => q.district === FLEET_FIELD && Math.hypot(q.pos[0] - p[0], q.pos[1] - p[1]) <= FLEET_ROAD_END_M);
  for (const r of roads) for (const e of [r.points[0], r.points.at(-1)]) ok(onRoad(e, r) || inArea(e) || atFleet(e), tag(`road ${r.id} ends nowhere at ${e}`));
  // cables: every consumer's hub reaches the main hub
  const cables = V.links.filter((l) => l.type === 'cable');
  const adj = {};
  for (const c of cables) {
    const a = c.points[0].placement, b = c.points.at(-1).placement;
    if (!a || !b) continue;
    (adj[a] ??= []).push(b); (adj[b] ??= []).push(a);
  }
  const seen = new Set(['hub-main']), stack = ['hub-main'];
  while (stack.length) for (const n of adj[stack.pop()] || []) if (!seen.has(n)) { seen.add(n); stack.push(n); }
  const hubs = V.placements.filter((p) => p.file === 'power-hub.json');
  for (const h of hubs.filter((x) => x.stored !== 'spare')) ok(seen.has(h.key), tag(`${h.key} not cabled to hub-main`));
  for (const r of reactors) ok(seen.has(r.key), tag(`${r.key} not cabled`));
  const consumers = V.placements.filter((p) => ['data-centre.json', 'battery-bank.json', 'depot.json', 'feed-bin.json', 'fold-array.json'].includes(p.file) || p.file.startsWith('regolith-') || p.file.startsWith('prop-'));
  for (const p of consumers) {
    const area = V.areas.find((a) => a.kind === 'district' && inPoly(p.pos, a.polygon));
    const hub = hubs.filter((h) => seen.has(h.key)).sort((a, b) => Math.hypot(a.pos[0] - p.pos[0], a.pos[1] - p.pos[1]) - Math.hypot(b.pos[0] - p.pos[0], b.pos[1] - p.pos[1]))[0];
    ok(hub && Math.hypot(hub.pos[0] - p.pos[0], hub.pos[1] - p.pos[1]) <= 500, tag(`${p.key} (${area?.id}) has no cabled hub within 500 m`));
  }
  // conductor on the reels
  const reel = designs['cable-reel.json'];
  const reelAl = reel.s.parts.filter((q) => reel.d.parts[q.index].material === 'aluminum' && reel.d.parts[q.index].color === '#ff7a45').reduce((a, q) => a + q.mass_kg, 0);
  const need = cables.reduce((a, c) => a + c.length_m * c.conductor.area_mm2 * 1e-6 * MATERIALS[c.conductor.material].density, 0);
  ok(MANIFEST[site]['cable-reel'] * reelAl >= need, tag(`cables need ${(need / 1000).toFixed(1)} t of aluminium, the reels carry ${(MANIFEST[site]['cable-reel'] * reelAl / 1000).toFixed(1)} t`));
  // ---------------------------------------------------------------- town (base 4)
  const avenue = V.links.find((l) => l.id === 'avenue');
  ok(avenue && avenue.length_m <= 450, tag(`avenue ${avenue?.length_m} m long`));
  const dens = density(V);
  for (const [id, r] of Object.entries(dens)) ok(r.covered_share >= 1 / 3, tag(`${id}: ${Math.round(100 * r.covered_share)}% of its ${r.floor_m2} m2 floor built or marked`));
  // pads: the surfaces the layout lists for things to stand on: platforms and sintered floors (each on its
  // district floor's plane, or level), reactor pit floors, ship aprons (15 m in from their edge), built landing pads
  const planeOf = (gr) => { const [ox, oz] = gr.plane.origin, [gx, gz] = gr.plane.grad || [0, 0]; return (x, z) => gr.plane.h0 + gx * (x - ox) + gz * (z - oz); };
  const mid = (poly) => [poly.reduce((t, q) => t + q[0], 0) / poly.length, poly.reduce((t, q) => t + q[1], 0) / poly.length];
  const grown = (poly, d) => { const c = mid(poly); return poly.map(([x, z]) => { const L = Math.hypot(x - c[0], z - c[1]) || 1; return [x + (x - c[0]) / L * d, z + (z - c[1]) / L * d]; }); };
  const level = [];
  for (const gr of V.graded) {
    if (!gr.plane || gr.polygon.length < 3) continue;
    if (gr.kind === 'platform' || gr.kind === 'sintered_floor') level.push({ id: gr.id, poly: gr.polygon, at: planeOf(gr), margin: 3 });
    else if (gr.kind === 'reactor_pit') level.push({ id: gr.id, poly: gr.polygon, at: planeOf(gr), margin: 2.2 });
    else if (gr.kind === 'apron') level.push({ id: gr.id, poly: grown(gr.polygon, -15 * Math.SQRT2), at: planeOf(gr), margin: 9 });
  }
  for (const pd of V.landing.pads.filter((p) => p.status === 'built')) { const h = pd.side_m / 2, y = g.h(pd.pos[0], pd.pos[1], 1); level.push({ id: pd.key, poly: [[pd.pos[0] - h, pd.pos[1] - h], [pd.pos[0] + h, pd.pos[1] - h], [pd.pos[0] + h, pd.pos[1] + h], [pd.pos[0] - h, pd.pos[1] + h]], at: () => y, margin: 5 }); }
  const counts = {};
  for (const p of [...V.placements, ...V.machines]) counts[p.file] = (counts[p.file] || 0) + 1;
  for (const p of V.placements) {
    const { s } = designs[p.file], foot = Math.max(s.bbox.size[0], s.bbox.size[2]);
    if (foot < 2.5 || counts[p.file] >= 100) continue;          // posts stand on the ground; the solar rows stand on their posts
    ok(level.some((l) => inPoly(p.pos, l.poly)), tag(`${p.key} stands on no listed pad`));
  }
  // where two pads' banks meet, their surfaces must meet too: no step is left between them
  // (pads on one district floor share its plane; level pads that touch share one height)
  const overlapQ = (A, B) => A.some((q) => inPoly(q, B)) || B.some((q) => inPoly(q, A)) || A.some((q, i) => { const r = A[(i + 1) % A.length]; return [0.25, 0.5, 0.75].some((t) => inPoly([q[0] + (r[0] - q[0]) * t, q[1] + (r[1] - q[1]) * t], B)); });
  let steps = 0;
  for (let i = 0; i < level.length; i++) for (let j = i + 1; j < level.length; j++) {
    const a = level[i], b = level[j], ca = mid(a.poly), cb = mid(b.poly);
    if (Math.abs(ca[0] - cb[0]) > 200 || Math.abs(ca[1] - cb[1]) > 200) continue;
    if (!overlapQ(grown(a.poly, a.margin * Math.SQRT2), grown(b.poly, b.margin * Math.SQRT2))) continue;
    // on the line between their middles, where one ends and the other begins
    let worst = 0;
    for (let t = 0.1; t < 0.95; t += 0.1) { const q = [ca[0] + (cb[0] - ca[0]) * t, ca[1] + (cb[1] - ca[1]) * t]; if (!inPoly(q, a.poly) && !inPoly(q, b.poly)) worst = Math.max(worst, Math.abs(a.at(q[0], q[1]) - b.at(q[0], q[1]))); }
    if (worst > 0.05) { steps++; fail(tag(`pads ${a.id} and ${b.id} meet at heights ${worst.toFixed(2)} m apart`)); }
  }
  checked++;
  // fire separation round the propellant tanks
  const tanksP = V.placements.filter((p) => ['tank-lox.json', 'tank-ch4.json'].includes(p.file));
  for (const t of tanksP) for (const p of V.placements) {
    if (p === t || p.file === t.file) continue;
    const d = Math.hypot(p.pos[0] - t.pos[0], p.pos[1] - t.pos[1]);
    if (d > 60) continue;
    const need = ['tank-lox.json', 'tank-ch4.json'].includes(p.file) ? TOWN.lox_ch4_m : TOWN.tank_clear_m;
    // the gap between the two footprints
    const A = footPoly(t), B = footPoly(p);
    const gap = A.some((q) => inPoly(q, B)) || B.some((q) => inPoly(q, A)) ? 0 : Math.min(...A.map((q) => polyDist(q, B)), ...B.map((q) => polyDist(q, A)));
    ok(gap >= need - 0.5, tag(`${p.key} ${gap.toFixed(1)} m from ${t.key} (${need} m wanted)`));
  }
  // a carrier and a handler at each of the three ships the scene shows unloading
  const gateL = V.landing.gate, byGate = V.landing.ships.slice().sort((a, b) => Math.hypot(a.pos[0] - gateL[0], a.pos[1] - gateL[1]) - Math.hypot(b.pos[0] - gateL[0], b.pos[1] - gateL[1]));
  for (const sh of [0, 2, 5].map((i) => byGate[i])) for (const f of ['carrier.json', 'handler.json']) ok(V.machines.some((m) => m.file === f && Math.hypot(m.pos[0] - sh.pos[0], m.pos[1] - sh.pos[1]) < 40), tag(`no ${f.replace('.json', '')} at ${sh.placement}`));
  // heights
  const noY = [...V.placements, ...V.machines].filter((p) => !Number.isFinite(p.y));
  ok(!noY.length, tag(`${noY.length} placements and machines without a ground height y (run tools/base/heights.mjs)`));

  // ---------------------------------------------------------------- the ground under the works
  const worked = V.graded.filter((gr) => ['district_floor', 'platform', 'plaza', 'sintered_floor', 'apron', 'reactor_pit', 'pad'].includes(gr.kind));
  let worstRock = { rock: 0 };
  for (const gr of worked) {
    const step = gr.kind === 'reactor_pit' ? 1.5 : sampleStep(gr.area_m2);
    const h = g.hard(gr.polygon, step);
    if (h.rock > worstRock.rock) worstRock = { rock: h.rock, id: gr.id };
    ok(h.ice === 0, tag(`${gr.id} (${gr.kind}) on ice-cemented ground: ${(100 * h.ice).toFixed(1)}% of it`));
    ok(h.rock <= ROCK_SPECKS, tag(`${gr.id} (${gr.kind}) on rock: ${(100 * h.rock).toFixed(1)}% of it`));
  }
  for (const id of ['quarry']) { const h = g.hard(V.areas.find((a) => a.id === id).polygon, 4); ok(h.ice === 0 && h.rock <= ROCK_SPECKS, tag(`${id}: ${(100 * h.ice).toFixed(1)}% ice-cemented, ${(100 * h.rock).toFixed(1)}% rock`)); }
  for (const sp of V.landing.fleet_spots) { const h = g.hard([[sp[0] - 18, sp[1] - 18], [sp[0] + 18, sp[1] - 18], [sp[0] + 18, sp[1] + 18], [sp[0] - 18, sp[1] + 18]], 4); ok(h.ice === 0, tag(`fleet spot ${sp} on ice-cemented ground`)); }
  // roads: no cut into ice-cemented ground (a road may cross it on fill)
  let roadCutHard = 0, roadHard = 0, roadN = 0;
  for (const r of roads) for (const [x, z, y] of r.profile || []) { roadN++; const m = g.mat(x, z); if (m === 'ice_cemented' || m === 'ice') { roadHard++; if (g.h(x, z, 2) > y + 0.1) roadCutHard++; } }
  ok(roadCutHard === 0, tag(`${roadCutHard} road profile points cut into ice-cemented ground`));
  // trenched cables: the ploughed lengths off ice-cemented ground (posts carry them across)
  for (const c of cables.filter((x) => x.trench)) {
    const pts = c.points.map((q) => (Array.isArray(q) ? q : byKey[q.placement]?.pos)).filter(Boolean);
    let s0 = 0, bad = 0;
    for (let i = 1; i < pts.length; i++) { const L2 = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); for (let t = 0; t < L2; t += 5) { const at = s0 + t, x = pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t / L2, z = pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t / L2, m = g.mat(x, z); if ((m === 'ice_cemented' || m === 'ice') && !(c.posts || []).some(([a2, b2]) => at >= a2 - 5 && at <= b2 + 5)) bad++; } s0 += L2; }
    ok(!bad, tag(`cable ${c.id}: ${bad * 5} m of trench in ice-cemented ground`));
  }
  log(`${site}: town ${avenue?.length_m} m avenue; built or marked ${Object.entries(dens).map(([k, r]) => `${k} ${Math.round(100 * r.covered_share)}%`).join(', ')}; ${level.length} pads, ${steps} steps; worst rock under worked ground ${(100 * worstRock.rock).toFixed(1)}% (${worstRock.id}); roads cross ice-cemented ground at ${roadHard} of ${roadN} profile points, on fill`);
  log(`${site}: ${V.placements.length} placements, ${V.links.length} links (${roads.length} roads, ${cables.length} cables), ${V.areas.length} areas, ${V.graded.length} graded, ${V.machines.length} machines; cable ${(need / 1000).toFixed(1)} t of ${(MANIFEST[site]['cable-reel'] * reelAl / 1000).toFixed(1)} t on reels; steepest under a placement ${worst.slope.toFixed(1)} deg (${worst.key}${worst.graded ? ', graded' : ''})`);
}
function segD([px, pz], [ax, az], [bx, bz]) {
  const dx = bx - ax, dz = bz - az, L = dx * dx + dz * dz;
  const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / L)) : 0;
  return Math.hypot(px - ax - t * dx, pz - az - t * dz);
}
// ---------------------------------------------------------------- the final ground, driven (tools/content/roadaudit.mjs)
// Every road's centre line and both edges, every junction and every founder machine's programmed route,
// at 10 cm over the shared height model: no grade over the limit measured over a metre, no step.
for (const site of Object.keys(MANIFEST)) {
  const a = await auditGround(site);
  checked += a.roads.length * 3 + a.junctions.length + a.routes.length;
  for (const f of a.fails) fail(f);
  log(`${site}: ground audit: ${a.roads.length} roads, ${a.junctions.length} junctions, ${a.routes.length} machines' routes; worst road ${(100 * a.worst.road_grade).toFixed(1)}% (limit ${100 * ROAD_GRADE_LIMIT}%), step ${a.worst.road_step} m (limit ${STEP_M}); junctions ${(100 * a.worst.junction_grade).toFixed(1)}%, step ${a.worst.junction_step} m; routes over their machine's limit by ${(100 * a.worst.route_grade_over).toFixed(1)} points at most, step ${a.worst.route_step} m`);
}
console.log(`${checked} checks, ${failed} failed`);
if (failed) process.exit(1);
