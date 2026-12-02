#!/usr/bin/env node
// SUPERSEDED for Season 0 v2 (gate-2 plan only): see layout2.mjs, works2.mjs, render2.mjs and tools/content/fleet.mjs.
// Works programme of the founder machines, and the per-site summary.
//   node tools/base/works.mjs
// Reads plan-<site>.json (layout.py) and budget-<site>.json (budget.mjs).
// Rates come from the designs' perf numbers plus the estimates in RATE (EST).
// Writes works into plan-<site>.json and summary-<site>.md.
import fs from 'node:fs';
import { catalog, dispatch, OUT, MARS } from './model.mjs';
import { MANIFEST, SEASON0, EST, DROPPED, LEGACY_STOWED } from './config.mjs';
import { SKETCHES } from './sketches.mjs';

const cat = catalog();
const SOL_H = MARS.sol_s / 3600;            // 24.66 h
const g = MARS.g, crr = 0.15;               // the game's rolling resistance (design.js)

// Estimates for things no design number gives. Each says why.
const RATE = {
  availability: 0.85,        // share of a sol a machine is not in maintenance, thermal waits or queues (EST)
  charger_W: 100000,         // depot charging bay (sketch: depot, four 100 kW bays)
  cut_speed: 0.5,            // m/s while the blade or scoop is in the ground: controllable, low-g traction (EST)
  dig_overhead_s: 45,        // lift, turn, dump into a hauler and come back per scoop (EST)
  dig_efficiency: 0.5,       // boulders, repositioning, waiting for haulers (EST)
  dig_draw: 0.35,            // average share of drive + scoop power while digging (EST)
  haul_speed: 5, empty_speed: 7,   // m/s on graded roads, autonomous convoy (EST; top speed by design 17 m/s)
  dump_s: 60,
  grade_speed: 1.0, grade_passes: 3, grade_eff: 0.6,    // m/s, passes per lane (EST)
  doze_m3_h: 60,             // short-push cut-to-fill with a 4 m blade (EST)
  plough_m_h: 200,           // cable plough laying speed incl. joints (EST)
  pick_s: 1200,              // ship crane lowers a pallet and the carrier takes it, per trip (EST)
  install_h: { 'fold-array': 1.5, default: 3, big: 8 },     // handler hours to set and connect (EST)
  quarry_extra: 0.0,
};

const cycleHours = (key, drawW) => {
  // Work hours per sol for a battery machine that charges at a depot bay.
  const Wh = cat[key].perf.battery_Wh * EST.battery_dod;
  const run = Wh / drawW, charge = Wh / RATE.charger_W;
  return { h_per_sol: SOL_H * RATE.availability * run / (run + charge + 0.5), run_h: run, charge_h: charge };
};

function rates() {
  const B = cat.excavator.perf, M = cat.hauler.perf, Gr = cat.grader.perf;
  const scoop = B.dig.width_m * B.dig.usable_depth_m * RATE.cut_speed;            // m3/s in the cut
  const fill = B.hopper_m3 / scoop;
  const badger_m3_h = B.hopper_m3 / (fill + RATE.dig_overhead_s) * 3600 * RATE.dig_efficiency;
  const badger_W = RATE.dig_draw * (B.drive_W + cat.excavator.power.scoop_W);
  const grader_m2_h = Gr.dig.width_m * RATE.grade_speed * 3600 * RATE.grade_eff / RATE.grade_passes;
  const grader_W = RATE.dig_draw * (Gr.drive_W + cat.grader.power.scoop_W);
  return {
    badger_m3_h, badger_W, badger: cycleHours('excavator', badger_W),
    grader_m2_h, grader_W, grader: cycleHours('grader', grader_W),
    mule_m3: M.hopper_m3, mule_kg: M.hopper_kg,
    cable_W: 0.4 * (cat['cable-layer'].perf.drive_W + cat['cable-layer'].power.scoop_W),
    handler_W: 0.3 * (cat.handler.perf.drive_W + cat.handler.power.motor_W),
    detail: { scoop_m3_s: scoop, hopper_fill_s: fill, badger_hopper_m3: B.hopper_m3, dig_force_N: B.dig.force_N, traction_N: B.dig.traction_N, grader_blade_m: Gr.dig.width_m },
  };
}

const tripJ = (massEmpty, load, d) => crr * g * ((massEmpty + load) * d + massEmpty * d) / 0.9;   // there and back, motor efficiency

function works(site, plan, budget, sols, R) {
  const man = MANIFEST[site];
  const items = [];
  const add = (it) => { items.push(it); return it; };
  const W = (hours, draw) => hours * draw * 3600;
  const roads = plan.links.filter((l) => l.type === 'road');
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const yard = plan.districts.find((d) => d.id === 'cargo').polygon;
  const yc = [yard.reduce((a, p) => a + p[0], 0) / 4, yard.reduce((a, p) => a + p[1], 0) / 4];
  const ships = plan.landing_zone.ships;
  const haulD = ships.reduce((a, s) => a + dist(s, plan.landing_zone.near_edge) + dist(plan.landing_zone.near_edge, plan.gate) + dist(plan.gate, yc), 0) / ships.length * 1.1;

  // 1. Unload and carry: one pallet or one heavy item per carrier trip.
  const pallets = budget.ships.filter((s) => s.mode === 'pallets').reduce((a, s) => a + s.pallets.length, 0);
  const bayPieces = budget.ships.filter((s) => s.mode === 'bay').reduce((a, s) => a + Object.entries(s.counts).reduce((b, [k, q]) => b + (cat[k].shipped_kg > 3000 ? q : 0), 0) + Math.ceil(Object.entries(s.counts).reduce((b, [k, q]) => b + (cat[k].shipped_kg <= 3000 ? q * cat[k].shipped_kg : 0), 0) / 15000), 0);
  const trips = pallets + bayPieces;
  const carrierTrip_h = (haulD / RATE.haul_speed + haulD / RATE.empty_speed + RATE.pick_s * 2) / 3600;
  const carrierKg = cat.carrier.mass_kg;
  const carrierE = trips * tripJ(carrierKg, 16000, haulD);
  add({ id: 'unload', what: `Unload ${budget.ships.length} ships and carry ${trips} loads to the cargo yard`, qty: trips, unit: 'trips', machine: 'carrier',
    hours: trips * carrierTrip_h, energy_J: carrierE, note: `${(haulD / 1000).toFixed(1)} km each way, ${RATE.haul_speed} m/s loaded; 20 min at each end` });

  // 2. Install: handler hours per item.
  let ih = 0;
  for (const [k, q] of Object.entries(man)) {
    if (['excavator', 'hauler', 'grader', 'paver', 'cable-layer', 'carrier', 'handler', 'pathfinder-rover', 'scout', 'cable-reel'].includes(k)) continue;
    ih += q * (RATE.install_h[k] ?? (cat[k].shipped_kg > 12000 ? RATE.install_h.big : RATE.install_h.default));
  }
  add({ id: 'install', what: 'Set and connect plant, arrays, batteries, data centres, hubs, tanks', qty: ih, unit: 'handler-h', machine: 'handler', hours: ih, energy_J: W(ih, R.handler_W) });

  // 3. Earthworks: district terraces, roads, berms, reactor pits, ship aprons.
  const terr = plan.districts.filter((d) => d.grading).reduce((a, d) => ({ vol: a.vol + Math.max(d.grading.cut, d.grading.fill), area: a.area + d.grading.area }), { vol: 0, area: 0 });
  add({ id: 'terraces', what: 'Grade district terraces (5% max fall, 25 cm tolerance) and the solar field', qty: terr.vol, unit: 'm3', area_m2: terr.area, machine: 'grader',
    hours: terr.area / R.grader_m2_h + terr.vol / RATE.doze_m3_h, energy_J: W(terr.area / R.grader_m2_h + terr.vol / RATE.doze_m3_h, R.grader_W) });
  const rv = roads.reduce((a, l) => ({ vol: a.vol + (l.earthwork?.volume || 0), area: a.area + (l.earthwork?.area || 0), len: a.len + l.length_m }), { vol: 0, area: 0, len: 0 });
  add({ id: 'roads', what: `Grade and compact ${(rv.len / 1000).toFixed(1)} km of roads`, qty: rv.area, unit: 'm2', volume_m3: rv.vol, machine: 'grader',
    hours: rv.area / R.grader_m2_h + rv.vol / RATE.doze_m3_h, energy_J: W(rv.area / R.grader_m2_h + rv.vol / RATE.doze_m3_h, R.grader_W) });
  const bermV = plan.landing_zone.berm_volume_m3;
  const bermLen = plan.landing_zone.berms.reduce((a, b) => a + b.length_m, 0);
  add({ id: 'berms', what: `Blast berms round the landing zone, ${(bermLen / 1000).toFixed(1)} km x 3 m`, qty: bermV, unit: 'm3', machine: 'excavator',
    hours: bermV / R.badger_m3_h, energy_J: W(bermV / R.badger_m3_h, R.badger_W), note: 'cut from a borrow ditch on the outer side, pushed up at the 35 deg angle of repose' });
  const pitV = plan.reactors.reduce((a, r) => a + r.pit.volume_m3, 0) * 2;   // dig the pit, then heap it back round as shielding
  add({ id: 'reactor-pits', what: `Dig ${plan.reactors.length} reactor pits and heap the spoil round them`, qty: pitV / 2, unit: 'm3', machine: 'excavator',
    hours: pitV / R.badger_m3_h, energy_J: W(pitV / R.badger_m3_h, R.badger_W) });
  const apron = ships.length * plan.landing_zone.ship_grading.area_m2_each;
  add({ id: 'aprons', what: 'Grade an unloading apron round each landed ship', qty: apron, unit: 'm2', machine: 'grader', hours: apron / R.grader_m2_h, energy_J: W(apron / R.grader_m2_h, R.grader_W) });

  // 4. Cables.
  const cables = plan.links.filter((l) => l.type === 'cable');
  const cLen = cables.reduce((a, l) => a + l.length_m, 0);
  add({ id: 'cables', what: `Plough in ${(cLen / 1000).toFixed(1)} km of power cable`, qty: cLen, unit: 'm', machine: 'cable-layer', hours: cLen / RATE.plough_m_h, energy_J: W(cLen / RATE.plough_m_h, R.cable_W),
    note: `${(cables.reduce((a, l) => a + l.mass_kg, 0) / 1000).toFixed(1)} t of aluminium` });

  // Machine hours by type and sols to finish with the whole fleet of that type.
  const fleet = { carrier: man.carrier, handler: man.handler, grader: man.grader, excavator: man.excavator, 'cable-layer': man['cable-layer'] };
  const hps = { carrier: cycleHours('carrier', 15000).h_per_sol, handler: cycleHours('handler', R.handler_W).h_per_sol, grader: R.grader.h_per_sol, excavator: R.badger.h_per_sol, 'cable-layer': cycleHours('cable-layer', R.cable_W).h_per_sol };
  const byType = {};
  for (const it of items) {
    byType[it.machine] = (byType[it.machine] || 0) + it.hours;
    it.machine_sols = it.hours / hps[it.machine];
  }
  const finish = Object.fromEntries(Object.entries(byType).map(([k, h]) => [k, h / (fleet[k] * hps[k])]));
  // Order: carriers and handlers bring the plant up; graders and the cable layer
  // run alongside. Power is fully up when the last of install / cables / pits is done.
  const powerUp = Math.max(finish.handler, finish['cable-layer'] ?? 0, Math.min(finish.excavator, 999)) + 2;
  const gOf = (ids) => items.filter((it) => ids.includes(it.id)).reduce((a, it) => a + it.hours, 0);
  const lzReady = Math.max(gOf(['roads', 'aprons']) / (fleet.grader * hps.grader), gOf(['berms']) / (fleet.excavator * hps.excavator), powerUp) + 1;

  // 5. Quarry and propellant from the dispatch; 6. pads from the pavers' energy.
  const vehE = items.reduce((a, it) => a + it.energy_J, 0);
  const water = EST.water[site];
  const wantProcess = (budget.installed.prop_W + budget.installed.regolith_W);
  const busy = Math.max(1, Math.min(sols, Math.ceil(Math.max(...Object.values(finish)))));
  const d = dispatch(site, man, { sols, launchMs: Date.parse(SEASON0.launch_utc), chargeJ_per_sol: vehE / busy, chargeSols: busy });
  // only count sols after the plant is up; ramp linearly before
  let paverJ = 0, procJ = 0;
  d.perSol.forEach((s, i) => {
    const f = Math.min(1, i / powerUp);
    procJ += s.process * f;
    if (i >= lzReady) paverJ += s.paver * f;
  });
  const kWhPerCH4 = EST.prop_kWh_per_kg_CH4 + EST.water_per_CH4 * water.MJ_per_kg_feed / water.wt / 3.6;
  let CH4 = procJ / 3.6e6 / kWhPerCH4;
  const capCH4 = man['tank-methane'] * cat['tank-methane'].perf.tank_contents_kg.methane;
  const capO2 = man['tank-oxygen'] * cat['tank-oxygen'].perf.tank_contents_kg.oxygen;
  const fullBy = Math.min(capCH4 / CH4, capO2 / (CH4 * EST.O2_per_CH4));
  const tanksFull = fullBy < 1;
  if (tanksFull) CH4 *= fullBy;
  const feed_kg = CH4 * EST.water_per_CH4 / water.wt;
  const quarry_m3 = feed_kg / 1500;
  const pad_m2 = EST.pad_side_m ** 2;
  const J_m2 = (t) => t * EST.sintered_density * EST.sinter_MJ_per_kg * 1e6;
  const pads14 = paverJ / (J_m2(EST.pad_slab_m) * pad_m2);
  const pads5 = paverJ / (J_m2(EST.pad_skin_m) * pad_m2);
  add({ id: 'quarry', what: 'Dig the quarry and haul feed to the bins', qty: quarry_m3, unit: 'm3', machine: 'excavator',
    hours: quarry_m3 / R.badger_m3_h, energy_J: W(quarry_m3 / R.badger_m3_h, R.badger_W), note: `${(feed_kg / 1000).toFixed(0)} t of feed at ${(water.wt * 100).toFixed(1)} wt% water` });
  add({ id: 'pads', what: 'Sinter landing pads, 36.4 m square', qty: pads14, unit: 'pads (14 cm)', machine: 'paver', hours: paverJ / 250000 / 3600,
    energy_J: paverJ, note: `${pads5.toFixed(1)} pads if a 5 cm skin is enough; ${(J_m2(EST.pad_slab_m) / 1e6).toFixed(0)} MJ per m2 at 14 cm` });
  hps.paver = SOL_H * RATE.availability; fleet.paver = man.paver;
  for (const it of items.slice(-2)) it.machine_sols = it.hours / hps[it.machine];
  return {
    sols, rates: R.detail, items, by_type_hours: byType, fleet, hours_per_sol: hps, finish_sols: finish,
    power_up_sol: powerUp, lz_ready_sol: lzReady,
    energy: { ...Object.fromEntries(Object.entries(d.acc).map(([k, v]) => [k, typeof v === 'number' && !k.startsWith('hours') && k !== 'sols' ? v : v])), vehicles_J: vehE },
    products: { CH4_kg: CH4, O2_kg: CH4 * EST.O2_per_CH4, water_kg: CH4 * EST.water_per_CH4, feed_kg, quarry_m3, tanks_full: tanksFull, kWh_per_kg_CH4: kWhPerCH4,
      pads_14cm: pads14, pads_5cm: pads5, paver_J: paverJ, compute_MWh: d.acc.firm / 3.6e9 },
    window: { start: new Date(d.start).toISOString().slice(0, 10), end: SEASON0.launch_utc.slice(0, 10), dark_hours: d.sunNightHours },
    per_sol: d.perSol.map((s) => ({ solar_MWh: +(s.solar / 3.6e9).toFixed(2), paver_MWh: +(s.paver / 3.6e9).toFixed(2), process_MWh: +(s.process / 3.6e9).toFixed(2) })),
  };
}

// Storm and polar-night check: firm loads against reactor output alone.
function firmCheck(site, budget) {
  const I = budget.installed;
  const firmNight = I.compute_W + I.keepwarm_W + I.aux_W + I.light_W;
  const rx = I.reactor_W * 0.97;
  return { firm_W: firmNight, reactor_W: rx, dcs_on_reactors: Math.max(0, Math.floor((rx - I.keepwarm_W - I.aux_W - I.light_W) / cat['data-centre'].perf.compute_W)), margin_W: rx - firmNight };
}

const t = (kg) => (kg / 1000).toFixed(kg >= 1e5 ? 0 : 1);
const f0 = (x) => Math.round(x).toLocaleString('en-US');
const MW = (w) => (w / 1e6).toFixed(2);

const DESIGNS_NEW = Object.keys(SKETCHES);

function summary(site, plan, budget, runs) {
  const r = runs[SEASON0.sols_default];
  const I = budget.installed;
  const fc = firmCheck(site, budget);
  const man = MANIFEST[site];
  const L = [];
  const T = site[0].toUpperCase() + site.slice(1);
  L.push(`# ${T}: Season 0 base plan`, '');
  L.push(...plan.concept.map((c) => `- ${c}`), '');
  L.push(`Maps: \`${site}-overview.png\`, \`${site}-core.png\` (and \`-portrait\` versions), \`${site}-locator.png\`. Layout data: \`plan-${site}.json\`.`, '');
  L.push('## Budget', '');
  const shipped = budget.ships.reduce((a, s) => a + s.mass_kg, 0);
  const nb = budget.ships.filter((s) => s.mode === 'bay').length;
  L.push(`20 ships: ${nb} full-bay (old plants and tanks, too big for a pallet) and ${20 - nb} on pallets. ${t(shipped)} t landed of 2,000 t possible: every ship is full by volume before it is full by mass (packed by the cargo-v2 packer).`, '');
  L.push('| group | items | landed t |', '|---|---|--:|');
  const groups = [
    ['Power', ['reactor-unit', 'fold-array', 'battery-bank', 'power-hub', 'cable-reel']],
    ['Industry', ['regolith-plant', 'propellant-plant', 'feed-bin']],
    ['Storage', ['tank-oxygen', 'tank-methane']],
    ['Compute', ['data-centre']],
    ['Vehicles', ['excavator', 'hauler', 'grader', 'paver', 'cable-layer', 'carrier', 'handler', 'depot', 'pathfinder-rover', 'scout']],
    ['Landing zone, lamps', ['beacon', 'lamp-post']],
  ];
  for (const [gname, keys] of groups) {
    const ks = keys.filter((k) => man[k]);
    L.push(`| ${gname} | ${ks.map((k) => `${man[k]} ${cat[k].name}`).join(', ')} | ${t(ks.reduce((a, k) => a + man[k] * cat[k].shipped_kg, 0))} |`);
  }
  L.push('');
  const solarSol = r.energy.solar / r.sols / 3.6e9;
  L.push('| power | value |', '|---|--:|');
  L.push(`| Solar, clear noon (Fold arrays) | ${MW(I.solar_tilt_W)} MW |`);
  L.push(`| Solar, average sol in the ${r.sols}-sol window | ${(solarSol * 1000 / SOL_H / 1000).toFixed(2)} MW (${solarSol.toFixed(0)} MWh/sol) |`);
  L.push(`| Reactors, day and night | ${MW(I.reactor_W)} MW (${plan.reactors.length} x 40 kWe) |`);
  L.push(`| Batteries | ${(I.battery_Wh / 1e6).toFixed(1)} MWh |`);
  L.push(`| Night and storm load (compute, keep-warm, lamps) | ${MW(fc.firm_W)} MW; ${fc.dcs_on_reactors >= man['data-centre'] ? `reactors alone carry all ${man['data-centre']} data centres with ${MW(fc.margin_W)} MW to spare` : `reactors alone carry ${fc.dcs_on_reactors} of ${man['data-centre']} data centres; the rest stop in a dust storm`} |`);
  L.push(`| Compute | ${MW(I.compute_W)} MW (${man['data-centre']} data centres) |`);
  L.push(`| Propellant chain (plants at full rate) | ${MW(I.prop_W + I.regolith_W)} MW |`);
  L.push(`| Pavers (daytime surplus only) | ${MW(I.paver_W)} MW |`);
  L.push(`| Vehicle charging, whole programme | ${(r.energy.vehicles_J / 3.6e9).toFixed(0)} MWh |`, '');
  L.push('## Works by launch day', '');
  L.push(`Landing ${r.window.start} (parameter), launch ${r.window.end}. Real sun at the site for those dates. Plant is installed over the first ${r.power_up_sol.toFixed(0)} sols; pavers start on sol ${r.lz_ready_sol.toFixed(0)}.`, '');
  L.push('| work | quantity | machine | machine-sols |', '|---|--:|---|--:|');
  for (const it of r.items) {
    if (it.id === 'pads') continue;
    L.push(`| ${it.what} | ${f0(it.qty)} ${it.unit} | ${cat[it.machine].name} | ${it.machine_sols.toFixed(1)} |`);
  }
  L.push('');
  L.push(`| by launch, after N sols | ${SEASON0.sols_scan.join(' | ')} |`, `|---|${SEASON0.sols_scan.map(() => '--:').join('|')}|`);
  const row = (name, fn) => L.push(`| ${name} | ${SEASON0.sols_scan.map((n) => fn(runs[n])).join(' | ')} |`);
  row('landing date', (x) => x.window.start);
  row('earthworks, cables, install done', (x) => (Math.max(...Object.values(x.finish_sols)) <= x.sols ? 'yes' : 'no'));
  row('sintered pads, 14 cm', (x) => Math.floor(x.products.pads_14cm));
  row('sintered pads, 5 cm skin', (x) => Math.floor(x.products.pads_5cm));
  row('methane, t', (x) => t(x.products.CH4_kg) + (x.products.tanks_full ? ' (tanks full)' : ''));
  row('oxygen, t', (x) => t(x.products.O2_kg));
  row('water made, t', (x) => t(x.products.water_kg));
  row('quarry dug, m3', (x) => f0(x.products.quarry_m3));
  row('compute delivered, MWh', (x) => f0(x.products.compute_MWh));
  L.push('');
  L.push('Machine rates (from the designs, with the estimates in `tools/base/works.mjs`): Badger digs ' +
    `${(r.rates.scoop_m3_s * 3600).toFixed(0)} m3/h in the cut (2.5 m x 0.30 m at 0.5 m/s), ${f0(rates().badger_m3_h)} m3/h over a shift; ` +
    `Grader finishes ${f0(rates().grader_m2_h)} m2/h; cable plough 200 m/h; carriers one pallet per trip. ` +
    `Sintering at the game's 3.6 MJ/kg costs 958 MJ per m2 of 14 cm pad: one pad is 1.27 TJ, so pads are paid for in sunlight, not in digging.`, '');
  const pick = (n) => runs[n].products;
  L.push('## Choices for the owner', '');
  L.push(`1. **Pad thickness.** The current pad design is a 14 cm slab: ${Math.floor(pick(120).pads_14cm)} pads by launch. A 5 cm sintered skin on compacted ground gives ${Math.floor(pick(120).pads_5cm)}. Same sunlight either way.`);
  if (site === 'jezero') {
    L.push(`2. **Re-cut the old plants and tanks.** They need ${nb} full-bay ships that carry ${t(budget.ships.filter((s) => s.mode === 'bay').reduce((a, s) => a + s.mass_kg, 0) / nb)} t each on average. As pallet modules they would free roughly 2 to 4 ships for more arrays and pavers (estimate). Default: keep them as they are.`);
    L.push(`3. **Landing date.** 120 sols before launch (default) finishes every earthwork and gives ${Math.floor(pick(120).pads_14cm)} pads; 60 sols leaves the terraces unfinished; 240 sols fills the methane tank and gives ${Math.floor(pick(240).pads_14cm)} pads.`);
  } else {
    L.push(`2. **Reactor count.** 20 units (${t(20 * cat['reactor-unit'].shipped_kg)} t) carry all ${man['data-centre']} data centres through the polar night with ${MW(fc.margin_W)} MW to spare for water and fuel. Fewer reactors means compute stops in winter.`);
    L.push(`3. **Landing date and season.** Landing 120 sols before launch (late Oct 2026) catches the sun coming back toward the Jan-Jul 2027 midnight sun: ${Math.floor(pick(120).pads_14cm)} pads. 240 sols starts at the end of the Feb-Jul 2026 polar night, so the extra sols are dim: ${Math.floor(pick(240).pads_14cm)} pads, though the methane tanks fill.`);
  }
  L.push('');
  return L;
}

function designsDoc() {
  const L = ['# Designs needed for Season 0 v2', '',
    'Numbers are from `computeDesign()` (cargo-v2 copy) on sketches in `tools/base/sketches.mjs`. The content agent builds the real files to these targets; stowed size is what packing used.', '',
    '## New', '', '| design | role | mass, t (landed) | stowed, m | power | count J / K |', '|---|---|--:|---|---|--:|'];
  for (const [k, sk] of Object.entries(SKETCHES)) {
    const e = cat[k], p = e.perf;
    const pw = [p.reactor_W && `${p.reactor_W / 1000} kWe, ${p.reactor_keep_out_radius_m} m keep-out`, p.solar_W > 200 && `${(p.solar_W / 1000).toFixed(1)} kW clear noon`,
      e.power.motor_W && `draws ${(e.power.motor_W / 1000).toFixed(0)} kW`, p.battery_Wh && `${(p.battery_Wh / 1000).toFixed(0)} kWh`, p.top_speed_mps && `${p.top_speed_mps.toFixed(0)} m/s`,
      p.dig && `cuts ${p.dig.width_m} x ${p.dig.usable_depth_m.toFixed(2)} m`, p.hopper_m3 && `hopper ${p.hopper_m3.toFixed(1)} m3`].filter(Boolean).join('; ');
    L.push(`| ${e.name} (\`${k}\`) | ${sk.role} | ${(e.mass_kg / 1000).toFixed(2)} (${(e.shipped_kg / 1000).toFixed(2)}) | ${sk.stowed.join(' x ')} | ${pw} | ${MANIFEST.jezero[k] || 0} / ${MANIFEST.korolev[k] || 0} |`);
  }
  L.push('', 'Landed mass excludes sintered-regolith ballast and floors cast on Mars. The paver\'s sinter head has no part type yet: its 250 kW draw rides on a `motor` part and its hardware is an electronics box at about 2 kg/kW (estimate). A process-heat part (`heater`) would make plants and pavers honest; that is a format change for the lead.', '');
  L.push('## Legacy designs, small revisions', '');
  for (const [k, v] of Object.entries(LEGACY_STOWED)) L.push(`- \`${k}.json\`: ${v.note} (stowed ${v.size.join(' x ')} m).`);
  L.push('- `regolith-plant.json`, `propellant-plant.json`, `tank-oxygen.json`, `tank-methane.json`: reused as they are, full-bay only. Tanks ship empty.', '');
  L.push('## Dropped', '');
  for (const [k, v] of Object.entries(DROPPED)) L.push(`- \`${k}\`: ${v}.`);
  L.push('- `landing-pad.json` stays: it is sintered on site by the pavers, not cargo.');
  return L.join('\n') + '\n';
}

const R = rates();
fs.writeFileSync(`${OUT}/designs-needed.md`, designsDoc());
for (const site of Object.keys(MANIFEST)) {
  const plan = JSON.parse(fs.readFileSync(`${OUT}/plan-${site}.json`, 'utf8'));
  const budget = JSON.parse(fs.readFileSync(`${OUT}/budget-${site}.json`, 'utf8'));
  const runs = {};
  for (const n of SEASON0.sols_scan) runs[n] = works(site, plan, budget, n, R);
  const r = runs[SEASON0.sols_default];
  plan.works = { landing_param: 'launch_utc minus N sols', launch_utc: SEASON0.launch_utc, default_sols: SEASON0.sols_default,
    rates: RATE, programme: r.items.map(({ id, what, qty, unit, machine, hours, machine_sols, energy_J, note }) => ({ id, what, qty: +qty.toFixed(1), unit, machine, hours: +hours.toFixed(1), machine_sols: +machine_sols.toFixed(2), energy_MWh: +(energy_J / 3.6e9).toFixed(2), note })),
    finish_sols: r.finish_sols, power_up_sol: r.power_up_sol, lz_ready_sol: r.lz_ready_sol,
    scan: Object.fromEntries(Object.entries(runs).map(([n, x]) => [n, { window: x.window, products: x.products }])) };
  plan.budget = { ships: budget.ships, installed: budget.installed, firm: firmCheck(site, budget) };
  // pads actually built by the default launch day
  const built = Math.floor(r.products.pads_14cm);
  for (const p of plan.placements.filter((p) => p.file === 'landing-pad.json')) {
    const i = +p.name.split(' ')[1];
    p.status = i <= built ? 'built' : 'planned';
  }
  fs.writeFileSync(`${OUT}/plan-${site}.json`, JSON.stringify(plan, null, 1));
  fs.writeFileSync(`${OUT}/works-${site}.json`, JSON.stringify(runs, null, 1));
  const L = summary(site, plan, budget, runs);
  fs.writeFileSync(`${OUT}/summary-${site}.md`, L.join('\n'));
  console.log(L.join('\n'));
  console.log('finish sols', JSON.stringify(r.finish_sols), 'power up', r.power_up_sol.toFixed(1), 'lz', r.lz_ready_sol.toFixed(1));
}
