#!/usr/bin/env node
// Season 0 v2: the founder machines' works programme and the power budget,
// from the landing date in config.mjs to the opening day and on after it.
//   node tools/base/works2.mjs [site ...]
// Reads <OUT_DIR>/layout-<site>.json (layout2.mjs) and fleet-<site>.json
// (tools/content/fleet.mjs). Writes works-<site>.json and summary-<site>.md to
// <OUT_DIR> (config.mjs) and the final layout content/season0/site-<site>.json.
//
// Machine speeds and dig rates come from shared/sim/model.js (the engine's own
// model) applied to each design. The engine's dig cycle adds a fixed overhead
// per hopper load (back out, turn, hand over, return); 170 s reproduces the
// engine's real-cycle figures of about 9 m3/h for Mole 1 and 53 m3/h for Badger.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeDesign } from '../../shared/design.js';
import { machineModel, rideSpeed, driveRates, digPerformance } from '../../shared/sim/model.js';
import { sunAtSite } from '../../shared/marstime.js';
import { SITES, MARS, PALLET, STARSHIP } from '../../shared/constants.js';
import { SEASON0, EST, installed, SPARES, OUT_DIR } from './config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTENT = path.resolve(here, '../../content/season0');
const OUT = OUT_DIR;
const SOL_S = MARS.sol_s, SOL_H = SOL_S / 3600;
const DAY_MS = 86400e3;

// ---------------------------------------------------------------- estimates (EST) the designs cannot give
export const RATE = {
  dig_overhead_s: 170,          // per hopper load: calibrated to the engine's real cycle (see header)
  unload_s_per_m3: 4,           // server/world-actions.js UNLOAD_S_PER_M3
  availability: 0.85,           // share of a sol not lost to faults, cleaning, queues (EST)
  charger_W: 100000,            // depot bay (four per depot) (EST)
  grade_passes: 2, grade_eff: 0.6,  // trimming passes per strip, share of time on the blade (EST)
  plough_passes: 2,             // 0.6 m slot from a 0.22 m first cut and a 0.5 m second (model)
  reel_change_h: 1,             // per 1 km of cable (EST)
  crane_h_per_pallet: 0.4,      // the ship's crane lowers a pallet to a carrier (EST)
  yard_h_per_pallet: 0.15,      // the carrier lowers it in the yard (EST)
  install_h: { 'fold-array': 0.8, 'reactor-unit': 10, 'battery-bank': 4, 'data-centre': 4, 'power-hub': 4, depot: 30, 'tank-lox': 3, 'tank-ch4': 3,
    'feed-bin': 4, 'regolith-intake': 5, 'regolith-kiln': 6, 'regolith-condenser': 5, 'prop-electrolyser': 5, 'prop-sabatier': 5, 'prop-liquefier': 5,
    'lamp-post': 0.5, beacon: 0.5, 'cable-reel': 0.5 },
  handler_draw_W: 12000,        // average while lifting and driving (EST from its 20 kW slew drive and wheels)
  keepwarm_vehicle_W: { jezero: 800, korolev: 1500 },   // parked machines (EST)
  keepwarm_plant_frac: { jezero: 0.03, korolev: 0.05 }, // share of installed plant draw at night (EST)
};

// ---------------------------------------------------------------- designs and machine rates
const D = {};
const design = (k) => (D[k] ??= (() => { const d = JSON.parse(fs.readFileSync(path.join(CONTENT, k + '.json'), 'utf8')); return { d, s: computeDesign(d) }; })());
function machine(k) {
  const { d, s } = design(k), m = machineModel(s, d);
  const out = { key: k, name: s.name, mass_kg: s.mass_kg, battery_Wh: s.perf.battery_Wh, charge_W: Math.min(s.perf.battery_max_W, RATE.charger_W),
    v_loose: rideSpeed(m, 'loose'), v_road: rideSpeed(m, 'graded'), drive: (load, road) => driveRates(m, load, road ? 'graded' : 'loose')(0), model: m };
  if (m.cutter) {
    const und = digPerformance(m, 0, 2, m.cutter.width_m, 0, 'regolith'), loose = digPerformance(m, 0, 2, m.cutter.width_m, 0, 'loose');
    out.cut = { undisturbed: und, loose };
    if (m.hopper_m3 > 0.05) {
      const fill = m.hopper_m3 / und.m3PerSecond, unload = m.hopper_m3 * RATE.unload_s_per_m3;
      out.dig_m3_h = m.hopper_m3 / (fill + unload + RATE.dig_overhead_s) * 3600;
      out.dig_W = und.Wh_per_m3 * und.m3PerSecond * 3600 * fill / (fill + unload + RATE.dig_overhead_s) + m.aux_W;
    }
  }
  return out;
}

// ---------------------------------------------------------------- sun
const D2R = Math.PI / 180;
/** Irradiance on a panel tilted 22 deg to the south, as a share of the game's 500 W/m2 rating (method of the gate-2 plan). */
function sunHour(site, t) {
  const { lat, lon } = SITES[site];
  const s = sunAtSite(lat, lon, t);
  const el = s.elevation;
  if (el <= 0) return { el, tilt: 0 };
  const tau = EST.tau[site];
  const m = 1 / Math.max(Math.sin(el * D2R), Math.sin(1 * D2R));
  const toa = 586 * (1.5237 / s.sunDistanceAU) ** 2;
  const beam = toa * Math.exp(-tau * m);
  const diffH = toa * Math.sin(el * D2R) * 0.45 * (1 - Math.exp(-tau * m));
  const [, u, so] = s.dir;
  const c22 = Math.cos(22 * D2R), s22 = Math.sin(22 * D2R);
  return { el, tilt: (beam * Math.max(0, u * c22 + so * s22) + diffH * (1 + c22) / 2) / 500 };
}

// ---------------------------------------------------------------- the programme
export function programme(site) {
  const L = JSON.parse(fs.readFileSync(`${OUT}/layout-${site}.json`, 'utf8'));
  const fleet = JSON.parse(fs.readFileSync(`${OUT}/fleet-${site}.json`, 'utf8'));
  const man = installed(site);     // spares flew but are not installed
  const t0 = Date.parse(SEASON0.landing_utc), tOpen = Date.parse(SEASON0.opening_utc);
  const openSol = (tOpen - t0) / 1000 / SOL_S, endSol = openSol + SEASON0.after_sols;

  const M = Object.fromEntries(['excavator', 'hauler', 'grader', 'carrier', 'handler', 'cable-layer', 'paver', 'pathfinder-rover', 'scout'].map((k) => [k, machine(k)]));
  const B = M.excavator, Mu = M.hauler, Gr = M.grader, Ca = M.carrier, Ha = M.handler, CL = M['cable-layer'];
  // the hours a machine can work in a sol, between charges
  const duty = (k, drawW) => {
    const m = M[k], run = 0.8 * m.battery_Wh / drawW, charge = 0.8 * m.battery_Wh / m.charge_W;
    return RATE.availability * run / (run + charge + 0.3);
  };
  const grader_m2_h = Gr.model.cutter.width_m * Gr.cut.loose.speed_mps * 3600 * RATE.grade_eff / RATE.grade_passes;
  const muleTrip = (d) => (d / Mu.drive(Mu.model.hopper_kg, false).speed_mps + d / Mu.v_loose + Mu.model.hopper_m3 * RATE.unload_s_per_m3 + 60) / 3600;
  const crew = (d) => { // m3/h of one Badger with Mules hauling d metres (Mules per Badger as fielded)
    const perB = man.hauler / man.excavator, mule = Mu.model.hopper_m3 / muleTrip(d);
    return d < 40 ? B.dig_m3_h : Math.min(B.dig_m3_h, perB * mule);
  };
  const dig = { badger_m3_h: B.dig_m3_h, mole_m3_h: M['pathfinder-rover'].dig_m3_h, grader_m2_h };
  const draws = {
    excavator: B.dig_W, hauler: 0.6 * Mu.model.drive_W, grader: 0.5 * (Gr.model.drive_W + Gr.model.scoop_W), carrier: 0.5 * Ca.model.drive_W,
    handler: RATE.handler_draw_W, 'cable-layer': 0.6 * (CL.model.drive_W + CL.model.scoop_W),
  };
  const hours = Object.fromEntries(Object.entries(draws).map(([k, w]) => [k, SOL_H * duty(k, w)]));

  // ---- tasks. Each: machine type, work in machine-hours, prerequisites, what it delivers.
  const T = [];
  const task = (t) => { T.push({ done: 0, start: null, end: null, ...t }); return t.id; };
  const G = Object.fromEntries(L.graded.map((g) => [g.id, g]));
  const road = (id) => L.links.find((l) => l.id === id);
  const yard = centroidOf(L.areas.find((a) => a.id === 'cargo').polygon);
  const lzGate = L.landing.gate, ships = L.placements.filter((p) => p.file === 'starship.json');
  const lzRoadLen = road('lz-road').length_m;
  const shipToYard = lzRoadLen + ships.reduce((a, s) => a + dist(s.pos, lzGate), 0) / ships.length + 300;
  const pallets = fleet.pallets;

  // carriers: every pallet from its ship to the yard (arrays straight to the solar field)
  const tripH = (d, roadShare) => {
    const vL = 1 / ((1 - roadShare) / Ca.drive(16670, false).speed_mps + roadShare / Ca.drive(16670, true).speed_mps);
    const vE = 1 / ((1 - roadShare) / Ca.v_loose + roadShare / Ca.v_road);
    return d / vL / 3600 + d / vE / 3600 + RATE.crane_h_per_pallet + RATE.yard_h_per_pallet;
  };
  const tripsH = pallets * tripH(shipToYard, 0.3);
  task({ id: 'unload', what: `Unload ${fleet.ships.length} ships: ${pallets} pallets by carrier to the cargo yard and the solar field`, type: 'carrier', work: tripsH, qty: pallets, unit: 'pallets', prio: 0,
    energy_Wh: pallets * (Ca.drive(16670, false).Wh_per_m + Ca.drive(0, false).Wh_per_m) * shipToYard });
  const heavy = ['reactor-unit', 'battery-bank', 'data-centre', 'regolith-kiln', 'regolith-intake', 'regolith-condenser', 'prop-electrolyser', 'prop-sabatier', 'prop-liquefier', 'tank-lox', 'tank-ch4', 'power-hub', 'feed-bin', 'depot'];
  const rf = L.placements.filter((p) => p.file === 'reactor-unit.json');
  const deliverD = L.placements.filter((p) => heavy.includes(p.file.replace('.json', ''))).reduce((a, p) => a + dist(yard, p.pos), 0);
  task({ id: 'deliver', what: 'Carry modules from the yard to their pads (reactors to the reactor field)', type: 'carrier', qty: heavy.reduce((a, k) => a + (man[k] || 0), 0), unit: 'modules', work: deliverD / 1.29 / 3600 * 2 + heavy.reduce((a, k) => a + (man[k] || 0) * 0.3, 0), after: ['unload:0.3'], prio: 1,
    energy_Wh: deliverD * (Ca.drive(16670, false).Wh_per_m + Ca.drive(0, false).Wh_per_m) });

  // earthworks
  const vol = (g) => Math.max(g.cut_m3, g.fill_m3);
  const ew = (id, what, ids, haul, prio, after = [], extra = {}) => {
    const list = ids.map((i) => G[i] || L.berms.find((b) => b.id === i)).filter(Boolean);
    const v = list.reduce((a, g) => a + (g.volume_m3 ?? vol(g)), 0);
    return task({ id, what, type: 'excavator', work: v / crew(haul) , qty: v, unit: 'm3', prio, after, parts: ids, haul_m: haul,
      energy_Wh: v / crew(haul) * (B.dig_W + Math.min(1, man.hauler / man.excavator) * draws.hauler), ...extra });
  };
  const trim = (id, what, area, prio, after = [], parts = []) => task({ id, what, type: 'grader', work: area / grader_m2_h, qty: area, unit: 'm2', prio, after, parts, energy_Wh: area / grader_m2_h * draws.grader });
  const pits = L.graded.filter((g) => g.kind === 'reactor_pit').map((g) => g.id);
  ew('reactor-pits', `Dig ${pits.length} reactor pits; heap the spoil round each as its shield berm`, pits, 10, 0, [], {});
  T.at(-1).work += L.berms.filter((b) => b.kind === 'shield').reduce((a, b) => a + b.volume_m3, 0) / B.dig_m3_h - L.graded.filter((g) => g.kind === 'reactor_pit').reduce((a, g) => a + g.cut_m3, 0) / B.dig_m3_h;
  T.at(-1).qty = L.berms.filter((b) => b.kind === 'shield').reduce((a, b) => a + b.volume_m3, 0);
  const pads = L.graded.filter((g) => ['platform', 'plaza', 'sintered_floor'].includes(g.kind)).map((g) => g.id);
  ew('platforms', 'Level the platforms under plant, batteries, data centres, hubs and depots', pads, 30, 0);
  const coreRoads = ['avenue', 'lz-road', 'lz-spine', 'street-1', 'street-2', 'street-end'];
  const roadVol = (ids) => ids.map(road).filter(Boolean).reduce((a, r) => a + Math.max(r.cut_m3, r.fill_m3), 0);
  const roadArea = (ids) => ids.map(road).filter(Boolean).reduce((a, r) => a + r.trim_m2, 0);
  task({ id: 'haul-roads', what: 'Cut and fill the avenue and the road to the landing zone', type: 'excavator', work: roadVol(coreRoads) / crew(60), qty: roadVol(coreRoads), unit: 'm3', prio: 1, parts: coreRoads, energy_Wh: roadVol(coreRoads) / crew(60) * B.dig_W });
  trim('trim-haul-roads', 'Grade and compact the avenue, streets and the landing-zone road', roadArea(coreRoads), 0, ['haul-roads:0.2'], coreRoads);
  const aprons = L.graded.filter((g) => g.kind === 'apron');
  trim('aprons', 'Grade an unloading apron round each ship', aprons.reduce((a, g) => a + g.area_m2, 0), 0, [], aprons.map((g) => g.id));
  ew('apron-earth', 'Cut and fill under the aprons', aprons.map((g) => g.id), 20, 2);
  const solar = G['floor-solar'];
  ew('solar-earth', 'Fill craters and cut bumps in the solar field', ['floor-solar'], 60, 0);
  trim('solar-trim', 'Trim the solar field rows', solar.area_m2, 1, ['solar-earth:0.15'], ['floor-solar']);
  const order = ['power', 'compute', 'industry', 'vehicles', 'storage', 'cargo'];
  ew('district-floors', 'Grade the district floors (2% fall, 15 cm tolerance), power and compute first', order.map((d) => `floor-${d}`), 90, 3);
  trim('trim-floors', 'Trim the district floors', order.reduce((a, d) => a + G[`floor-${d}`].area_m2, 0), 3, ['district-floors:0.2'], order.map((d) => `floor-${d}`));
  const ditchB = L.berms.filter((b) => b.kind === 'blast' && !b.from_spoil_m3).map((b) => b.id), spoilB = L.berms.filter((b) => b.kind === 'blast' && b.from_spoil_m3).map((b) => b.id);
  if (ditchB.length) ew('blast-berms', 'Raise the blast berms between the landing zone and the base (3 m, from a borrow ditch)', ditchB, 15, 2);
  if (spoilB.length) ew('blast-berms-spoil', 'Raise blast berms from the earthworks\' surplus cut, hauled out from the town', spoilB, Math.round(lzRoadLen), 2);
  const otherRoads = L.links.filter((l) => l.type === 'road' && !coreRoads.includes(l.id)).map((l) => l.id);
  task({ id: 'other-roads', what: 'Cut, fill and grade the reactor, solar, quarry and service roads', type: 'excavator', work: roadVol(otherRoads) / crew(60), qty: roadVol(otherRoads), unit: 'm3', prio: 4, parts: otherRoads, energy_Wh: roadVol(otherRoads) / crew(60) * B.dig_W });
  trim('trim-other-roads', 'Grade the reactor, solar, quarry and service roads', roadArea(otherRoads), 4, ['other-roads:0.2'], otherRoads);
  // cables
  const cables = L.links.filter((l) => l.type === 'cable');
  const ploughV = CL.cut.undisturbed.speed_mps * 3600;      // m/h per pass
  const cableH = (ls) => ls.reduce((a, l) => a + l.length_m * RATE.plough_passes / ploughV + l.length_m / 1000 * RATE.reel_change_h, 0);
  // (with the buses between the town's and the field's hub modules and the lamp circuits: ploughed with the first)
  const first = cables.filter((l) => ['trunk-solar', 'feed-compute', 'feed-industry', 'feed-vehicles'].includes(l.id) || /^(bus-hub-(?!lz)|light-)/.test(l.id));
  const rx = cables.filter((l) => l.id === 'trunk-reactors' || l.id.startsWith('feed-reactor'));
  task({ id: 'cables-core', what: 'Plough in the solar trunk, the district feeders, the hub buses and the lamp circuits', type: 'cable-layer', work: cableH(first), qty: first.reduce((a, l) => a + l.length_m, 0), unit: 'm', prio: 0, parts: first.map((l) => l.id), energy_Wh: cableH(first) * draws['cable-layer'] });
  task({ id: 'cables-reactors', what: 'Plough in the reactor trunk and feeders', type: 'cable-layer', work: cableH(rx), qty: rx.reduce((a, l) => a + l.length_m, 0), unit: 'm', prio: 1, parts: rx.map((l) => l.id), energy_Wh: cableH(rx) * draws['cable-layer'] });
  const lzc = cables.filter((l) => l.id === 'trunk-lz' || /^(bus-hub-lz|feed-battery-lz-)/.test(l.id));
  task({ id: 'cables-lz', what: 'Plough in the landing-zone trunk for the pavers', type: 'cable-layer', work: cableH(lzc), qty: lzc.reduce((a, l) => a + l.length_m, 0), unit: 'm', prio: 2, parts: lzc.map((l) => l.id), energy_Wh: cableH(lzc) * draws['cable-layer'] });
  // installs
  const inst = (id, what, keys, prio, after) => task({ id, what, type: 'handler', work: keys.reduce((a, k) => a + (man[k] || 0) * (RATE.install_h[k] || 3), 0), qty: keys.reduce((a, k) => a + (man[k] || 0), 0), unit: 'items', prio, after, keys,
    energy_Wh: keys.reduce((a, k) => a + (man[k] || 0) * (RATE.install_h[k] || 3), 0) * RATE.handler_draw_W });
  inst('install-arrays', `Set and unfold ${man['fold-array']} fold arrays`, ['fold-array'], 0, ['unload:0.05', 'solar-trim:0.02']);
  inst('install-power', 'Set hubs, battery banks and depots', ['power-hub', 'battery-bank', 'depot'], 0, ['deliver:0.1', 'platforms:0.4']);
  inst('install-reactors', 'Lower the reactor units into their pits and connect them', ['reactor-unit'], 1, ['deliver:0.4', 'reactor-pits:0.5']);
  inst('install-compute', 'Set and connect the data centres', ['data-centre'], 1, ['deliver:0.5', 'platforms:0.7']);
  inst('install-plant', 'Bolt up the regolith and propellant plants and the tank farm', ['feed-bin', 'regolith-intake', 'regolith-kiln', 'regolith-condenser', 'prop-electrolyser', 'prop-sabatier', 'prop-liquefier', 'tank-lox', 'tank-ch4'], 2, ['deliver:0.8', 'platforms:1']);
  inst('install-lz', 'Plant beacons and lamp posts', ['beacon', 'lamp-post'], 3, ['unload:0.5']);

  // ---- schedule, in steps of a quarter sol
  const dt = 0.25;
  const fleetN = { carrier: man.carrier, handler: man.handler, grader: man.grader, excavator: man.excavator, 'cable-layer': man['cable-layer'] };
  const reqMet = (t) => (t.after || []).every((r) => { const [id, f = '1'] = r.split(':'); const u = T.find((x) => x.id === id); return u && u.done >= Number(f) - 1e-9; });
  const trace = [];
  for (let sol = 0; sol < endSol; sol += dt) {
    for (const type of Object.keys(fleetN)) {
      let avail = fleetN[type] * hours[type] * dt;
      const ready = T.filter((t) => t.type === type && t.done < 1 && reqMet(t)).sort((a, b) => a.prio - b.prio);
      for (const t of ready) {
        if (avail <= 0) break;
        // installs cannot outrun deliveries (arrays: field trimming)
        let cap = 1;
        if (t.id === 'install-arrays') cap = Math.min(T.find((x) => x.id === 'unload').done * 1.0, T.find((x) => x.id === 'solar-trim').done + 0.05);
        if (t.id === 'install-reactors') cap = Math.min(T.find((x) => x.id === 'deliver').done, T.find((x) => x.id === 'reactor-pits').done);
        const room = Math.max(0, cap - t.done) * t.work;
        const use = Math.min(avail, room, (1 - t.done) * t.work);
        if (use <= 0) continue;
        if (t.start === null) t.start = sol;
        t.done = Math.min(1, t.done + use / t.work); avail -= use;
        if (t.done >= 1 - 1e-9 && t.end === null) t.end = sol + dt;
      }
    }
    trace.push({ sol, ...Object.fromEntries(T.map((t) => [t.id, t.done])) });
  }
  const at = (id, sol) => { const k = Math.min(trace.length - 1, Math.max(0, Math.floor(sol / dt))); return trace[k][id]; };

  // ---- power, hour by hour
  // Every source and load meets the 20 kV network through a hub module's converter (EST.hub.eff); a link
  // loses what layout2 worked out at its rated load, scaled with the power (I^2 R over P goes as P).
  const arrW = design('fold-array').s.perf.solar_W, dcW = design('data-centre').s.perf.compute_W;
  const HUB = EST.hub.eff, linkOf = (id) => L.links.find((l) => l.id === id);
  const lossAt = (id, W) => { const l = linkOf(id); return l && l.load_W > 0 ? l.loss * W / l.load_W : 0; };
  const hubN = (key) => L.placements.filter((p) => p.file === 'power-hub.json' && (p.key === key || p.key.startsWith(key + '-'))).length;
  const solarCapW = hubN('hub-solar') * EST.hub.rating_W, mainCapW = hubN('hub-main') * EST.hub.rating_W, lzCapW = hubN('hub-lz') * EST.hub.rating_W;
  const field = L.quantities.cables.field || { loss_W: 0, at_W: 1 };
  const feeds = L.links.filter((l) => l.id.startsWith('feed-reactor'));
  const rxUnitW = design('reactor-unit').s.perf.reactor_W, rxFeedLoss = feeds.length ? feeds.reduce((a, l) => a + l.loss, 0) / feeds.length : 0;
  const rxNet = (n) => n * rxUnitW * (1 - rxFeedLoss) * HUB * (1 - lossAt('trunk-reactors', n * rxUnitW));
  // banks by the landing-zone hub serve the pavers; the rest, at the main hub, carry the firm load
  const lzHubPos = L.placements.find((p) => p.key === 'hub-lz')?.pos;
  const banks = L.placements.filter((p) => p.file === 'battery-bank.json');
  const lzBanks = lzHubPos ? banks.filter((p) => dist(p.pos, lzHubPos) < 150).length : 0;
  const bankWh = design('battery-bank').s.perf.battery_Wh, batWh = bankWh * (man['battery-bank'] - lzBanks), batLzWh = bankWh * lzBanks;
  // the plants, stage by stage from the modules' own draws: the electrolyser sets the methane rate of a
  // propellant set (EST.electrolysis_kWh_per_kg_H2, EST.H2_per_CH4) and the kiln the water rate of a
  // regolith set (its heat over EST.water MJ_per_kg_feed, at wt); the plant runs at the slower of the two
  const motorW = (k) => design(k).d.parts.filter((p) => p.type === 'motor').reduce((a, p) => a + p.power_w * (p.mirror ? 2 : 1), 0);
  const water = EST.water[site];
  const setW = motorW('prop-electrolyser') + motorW('prop-sabatier') + motorW('prop-liquefier');
  const ch4PerSet = motorW('prop-electrolyser') / 1000 / (EST.electrolysis_kWh_per_kg_H2 * EST.H2_per_CH4);          // kg/h
  const regW = motorW('regolith-intake') + motorW('regolith-kiln') + motorW('regolith-condenser') + motorW('feed-bin');
  const waterPerReg = motorW('regolith-kiln') / (water.MJ_per_kg_feed * 1e6) * water.wt * 3600;                          // kg/h
  const kWhPerCH4 = setW / 1000 / ch4PerSet + EST.water_per_CH4 * regW / 1000 / waterPerReg;
  const ch4Max = Math.min((man['prop-electrolyser'] || 0) * ch4PerSet, (man['regolith-intake'] || 0) * waterPerReg / EST.water_per_CH4);
  const procMax = ch4Max * kWhPerCH4 * 1000;
  // tank cryocoolers keep the farm cold once there is product in it
  const coldW = ['tank-lox', 'tank-ch4'].reduce((a, k) => a + (man[k] || 0) * motorW(k), 0);
  const lightOf = (k) => design(k).d.parts.filter((p) => p.type === 'light').reduce((b, p) => b + (p.power_w || 20) * (p.mirror ? 2 : 1) * (p.array ? p.array.count.reduce((x, y) => x * y, 1) : 1), 0);
  const linkW = (k) => design(k).d.parts.filter((p) => p.type === 'starlink').reduce((b, p) => b + (p.size ? p.size[0] * p.size[1] : 0.59 * 0.38) * 335 * (p.mirror ? 2 : 1), 0);
  const fixed = ['power-hub', 'reactor-unit', 'feed-bin', 'depot', 'battery-bank', 'regolith-intake', 'regolith-kiln', 'regolith-condenser', 'prop-electrolyser', 'prop-sabatier', 'prop-liquefier', 'tank-lox', 'tank-ch4', 'lamp-post'];
  const lightsW = fixed.reduce((a, k) => a + (man[k] || 0) * lightOf(k), 0);
  // controls and links of everything that stands (the data centres' racks are the compute; their link is here)
  const auxW = [...fixed, 'data-centre'].reduce((a, k) => a + (man[k] || 0) * ((k === 'data-centre' ? 0 : design(k).s.perf.compute_W) + linkW(k)), 0);
  const vehicles = ['excavator', 'hauler', 'grader', 'paver', 'cable-layer', 'carrier', 'handler', 'pathfinder-rover', 'scout'].reduce((a, k) => a + (man[k] || 0), 0);
  const cap = batWh * 3600 * EST.battery_dod, capLz = batLzWh * 3600 * EST.battery_dod, rt = EST.battery_round_trip ** 0.5;
  let soc = 0, socLz = 0;
  const hoursTot = Math.round(endSol * SOL_H);
  const vehJ = T.reduce((a, t) => a + (t.energy_Wh || 0), 0) * 3600;
  const perSol = [];
  const acc = { solar: 0, nuclear: 0, firm: 0, firm_short: 0, process: 0, charge: 0, paver: 0, curtailed: 0, losses: 0 };
  const accOpen = {};
  const padJ = 0.14 * EST.sintered_density * EST.sinter_MJ_per_kg * 1e6 * EST.pad_side_m ** 2;
  // pavers wait for the landing-zone trunk and a trimmed pad; they draw through the trunk and the landing-zone hub
  // (EST.paver_draw_W each) and, when the network has nothing to spare, from the banks beside them
  const paverW = man.paver * EST.paver_draw_W, lzTrunkW = Math.min(linkOf('trunk-lz')?.load_W ?? paverW, lzCapW || paverW);
  let solAcc = null, fullSol = null;
  const capCH4 = (man['tank-ch4'] || 0) * tankCap(design('tank-ch4').d) * 422 * EST.tank_fill;
  const capO2 = (man['tank-lox'] || 0) * tankCap(design('tank-lox').d) * 1141 * EST.tank_fill;
  const day = { solar: 0 };   // the sunniest hour of the sol before the opening, as it was spent
  for (let h = 0; h < hoursTot; h++) {
    const t = t0 + h * 3600e3, sol = h / SOL_H;
    const sun = sunHour(site, t), night = sun.el <= 0;
    const solarOn = at('install-arrays', sol) * (at('cables-core', sol) > 0.3 ? 1 : 0);
    const rxOn = at('install-reactors', sol) * (at('cables-reactors', sol) >= 1 ? 1 : 0);
    const dcOn = at('install-compute', sol) * (at('cables-core', sol) >= 1 ? 1 : 0);
    const plantOn = at('install-plant', sol) >= 1 ? 1 : 0;
    const batOn = at('install-power', sol);
    const capNow = cap * batOn, capLzNow = capLz * batOn;
    if (h === 0) { soc = 0; socLz = 0; }
    // solar at the main hub's bus: the field's own wiring, the solar hub's converters (and their limit), the trunk
    const solarDc = man['fold-array'] * arrW * solarOn * sun.tilt * (1 - EST.soiling);
    const solarHubIn = Math.min(solarDc * (1 - field.loss_W / field.at_W * solarDc / (man['fold-array'] * arrW)), solarCapW || Infinity);
    const solarW = solarHubIn * HUB * (1 - lossAt('trunk-solar', solarHubIn * HUB));
    const rxW = rxOn * rxNet(man['reactor-unit']);
    let avail = solarW + rxW;
    const compute = man['data-centre'] * dcW * dcOn;
    const keep = RATE.keepwarm_plant_frac[site] * (procMax * plantOn + compute) * (night ? 1 : 0.4) + RATE.keepwarm_vehicle_W[site] * vehicles * (night ? 1 : 0.3);
    // (loads are drawn through their district hub's converter)
    const firm = compute + keep + auxW + coldW * plantOn + (night ? lightsW : 0), firmBus = firm / HUB;
    let short = 0;
    if (avail >= firmBus) avail -= firmBus;
    else { const need = Math.min(mainCapW || Infinity, (firmBus - avail) / rt); const got = Math.min(need, soc / 3600); soc -= got * 3600; short = (firmBus - avail - got * rt) * HUB; avail = 0; }
    // machines charge whenever there is power (their work energy spread over the busy sols)
    const chargeW = vehJ / (Math.max(1, Math.min(endSol, 60)) * SOL_S) * (sol < 60 ? 1 : 0.25);
    const ch = Math.min(chargeW, avail * HUB); avail -= ch / HUB;
    const full = acc.process / 3.6e6 / kWhPerCH4 >= capCH4 || acc.process / 3.6e6 / kWhPerCH4 * EST.O2_per_CH4 >= capO2;
    if (full && fullSol === null) fullSol = sol;
    let proc = plantOn && !full ? Math.min(procMax, avail * HUB) : 0; avail -= proc / HUB;
    if (plantOn && !full && proc < procMax && soc > 0.5 * capNow) { const x = Math.min(procMax - proc, (soc - 0.5 * capNow) / 3600 * rt * HUB); soc -= x / HUB / rt * 3600; proc += x; }
    const room = Math.max(0, (capNow - soc) / 3600 / rt), toBat = Math.min(room, avail, mainCapW || Infinity); soc += toBat * rt * 3600; avail -= toBat;
    const lzOn = at('cables-lz', sol) >= 1 && at('aprons', sol) >= 1;
    // pavers: through the trunk (its loss) and the landing-zone hub, then the banks there
    const lzIn = lzOn ? Math.min(lzTrunkW, avail) : 0, lzOut = lzIn * (1 - lossAt('trunk-lz', lzIn)) * HUB;
    let pav = Math.min(paverW, lzOut);
    const lzSpare = lzOut - pav, toLz = Math.min(lzSpare, Math.max(0, (capLzNow - socLz) / 3600 / rt));
    socLz += toLz * rt * 3600;
    const used = lzOut > 0 ? (pav + toLz) / lzOut * lzIn : 0; avail -= used;
    if (lzOn && pav < paverW && socLz > 0) { const x = Math.min(paverW - pav, socLz / 3600 * rt); socLz -= x / rt * 3600; pav += x; }
    const conv = solarHubIn * (1 - HUB) + rxOn * man['reactor-unit'] * rxUnitW * (1 - HUB) + (firm - short + ch + proc) * (1 / HUB - 1) + used * (1 - HUB);
    acc.solar += solarW * 3600; acc.nuclear += rxW * 3600; acc.firm += (firm - short) * 3600; acc.firm_short += short * 3600; acc.process += proc * 3600; acc.charge += ch * 3600; acc.paver += pav * 3600; acc.curtailed += avail * 3600; acc.losses += conv * 3600;
    if (Math.floor(sol) === Math.floor(openSol) - 1 && solarW > day.solar) Object.assign(day, { solar: solarW, solar_dc: solarDc, solar_hub_in: solarHubIn, reactors: rxW, firm, process: proc, charge: ch, to_batteries: toBat, pavers: pav, unused: avail, hub_heat_solar_W: solarHubIn * (1 - HUB) / Math.max(1, hubN('hub-solar')) });
    if (!solAcc) solAcc = { sol: Math.floor(sol), t: new Date(t).toISOString().slice(0, 10), solar: 0, nuclear: 0, firm: 0, short: 0, process: 0, paver: 0, curtailed: 0, dark_h: 0, compute: 0 };
    solAcc.solar += solarW; solAcc.nuclear += rxW; solAcc.firm += firm - short; solAcc.short += short; solAcc.process += proc; solAcc.paver += pav; solAcc.curtailed += avail; solAcc.dark_h += night ? 1 : 0; solAcc.compute += compute - Math.min(compute, short);
    if (Math.floor((h + 1) / SOL_H) > Math.floor(h / SOL_H)) { perSol.push(solAcc); solAcc = null; }
    if (sol < openSol && sol + 1 / SOL_H >= openSol) Object.assign(accOpen, JSON.parse(JSON.stringify(acc)));
  }
  // products
  const products = (a) => {
    const CH4 = a.process / 3.6e6 / kWhPerCH4;
    const feed = CH4 * EST.water_per_CH4 / water.wt;
    return { CH4_kg: CH4, O2_kg: CH4 * EST.O2_per_CH4, water_kg: CH4 * EST.water_per_CH4, feed_kg: feed, quarry_m3: feed / MARS.regolith_density, pads_14cm: a.paver / padJ, compute_MWh: a.firm / 3.6e9 };
  };
  const pOpen = products(accOpen), pEnd = products(acc);
  const plant = { setW, ch4PerSet, regW, waterPerReg, ch4Max, coldW, lzBanks, batLzWh, rxNet, solarCapW, mainCapW, lzCapW, lzTrunkW, HUB, day };
  return { fullSol, L, fleet, man, T, trace, at, openSol, endSol, dig, hours, draws, M, perSol, acc, accOpen, pOpen, pEnd, capCH4, capO2, kWhPerCH4, padJ, batWh, procMax, vehJ, lightsW, auxW, paverW, plant };
}

function tankCap(d) { const p = d.parts.find((q) => q.type === 'tank'); const r = p.radius - (p.shell || 0.004), h = p.height - 2 * (p.shell || 0.004); return Math.PI * r * r * (h - 2 * r) + 4 / 3 * Math.PI * r ** 3; }
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const centroidOf = (p) => [p.reduce((a, q) => a + q[0], 0) / p.length, p.reduce((a, q) => a + q[1], 0) / p.length];

export { sunHour, machine };

// ---------------------------------------------------------------- the v2 layout file
const r2 = (v) => Math.round(v * 100) / 100;
const mwh = (j) => +(j / 3.6e9).toFixed(1);

function assemble(site, P) {
  const { L, fleet, man, T, at, openSol } = P;
  const status = (id) => { const f = at(id, openSol); return f >= 1 - 1e-6 ? { status: 'done' } : f > 0 ? { status: 'partial', done: +f.toFixed(2) } : { status: 'planned' }; };
  const taskOf = (part) => T.find((t) => (t.parts || []).includes(part));
  // graded ground and berms with the state they are in on the opening day
  const graded = L.graded.map((g) => {
    const t = taskOf(g.id) || (g.kind === 'reactor_pit' ? T.find((x) => x.id === 'reactor-pits') : g.kind === 'apron' ? T.find((x) => x.id === 'aprons') : null);
    return { ...g, ...(t ? status(t.id) : { status: 'done' }) };
  });
  const berms = L.berms.map((b) => ({ ...b, ...(b.kind === 'shield' ? status('reactor-pits') : status(b.from_spoil_m3 ? 'blast-berms-spoil' : 'blast-berms')) }));
  // quarry pit: the feed dug to date plus the fill the earthworks borrowed, as one benched pit in the
  // quarry ground: two 2 m benches (a 2 m face, a 2 m shelf, a 2 m face, as shared/terrain cuts a
  // quarry) down to a floor at least 9 m wide (a Badger and a Mule side by side), sized to the volume.
  // Its ramp is the quarry road carried on: from the road's end (layout2.mjs ends it on the quarry's
  // long axis), straight on down at the roads' design grade (1 in 10) to the floor, along the pit's
  // near edge. The ramp is cut outside the pit for as far as the pit is too short to hold it.
  const bal = L.graded.reduce((a, g) => a + g.fill_m3 - g.cut_m3, 0) + L.links.filter((l) => l.type === 'road').reduce((a, l) => a + l.fill_m3 - l.cut_m3, 0);
  const pitV = P.pOpen.quarry_m3 + Math.max(0, bal);
  const depth = 4, grade = 0.1, aspect = 1.6, rimOut = 4, edge = 6;
  const qp = L.quarry.polygon, qc0 = L.quarry.centre, qRoad = L.links.find((l) => l.id === 'quarry-road');
  const qEnd = qRoad.points.at(-1), qPrev = qRoad.points.at(-2), endY = qRoad.profile.at(-1)[2];
  const e01 = Math.hypot(qp[1][0] - qp[0][0], qp[1][1] - qp[0][1]), e03 = Math.hypot(qp[3][0] - qp[0][0], qp[3][1] - qp[0][1]);
  const lenQ = Math.max(e01, e03), widQ = Math.min(e01, e03);
  const ql = Math.hypot(qEnd[0] - qPrev[0], qEnd[1] - qPrev[1]), qd = [(qEnd[0] - qPrev[0]) / ql, (qEnd[1] - qPrev[1]) / ql];
  let qn = [-qd[1], qd[0]];
  const rel = [qc0[0] - qEnd[0], qc0[1] - qEnd[1]];
  if (rel[0] * qn[0] + rel[1] * qn[1] < 0) qn = [-qn[0], -qn[1]];                   // across, toward the middle of the quarry
  const availS = rel[0] * qd[0] + rel[1] * qd[1] + lenQ / 2 - edge - rimOut, availT = rel[0] * qn[0] + rel[1] * qn[1] + widQ / 2 - edge - rimOut;
  const floorY = r2(L.quarry.ground.h0 - depth);
  const rampLen = Math.max(0, endY - floorY) / grade;
  // volume of the benched pit over a floor A x B (less the ramp's wedge): 4AB + 16(A + B) + 19
  let wide = Math.min(availT, Math.max(9, (-16 * (aspect + 1) + Math.sqrt(256 * (aspect + 1) ** 2 - 16 * aspect * (19 - pitV))) / (8 * aspect)));
  let lenA = Math.max(12, (pitV - 19 - 16 * wide) / (4 * wide + 16));
  let lead = Math.max(8, rampLen - lenA + 6);
  if (lead + lenA > availS) {
    lenA = Math.max(12, availS - lead);
    lead = Math.max(8, Math.min(lead, availS - lenA));
    wide = Math.min(availT, Math.max(9, (pitV - 19 - 16 * lenA) / (4 * lenA + 16)));
  }
  const qAt = (sa, t) => [qEnd[0] + qd[0] * sa + qn[0] * t, qEnd[1] + qd[1] * sa + qn[1] * t];
  const rampTop = qEnd;
  const pitPoly = [qAt(lead, 0), qAt(lead + lenA, 0), qAt(lead + lenA, wide), qAt(lead, wide)].map((p) => p.map(r2));
  const holds = 4 * lenA * wide + 16 * (lenA + wide) + 19;
  if (holds < pitV * 0.97) L.notes.push(`the quarry ground holds a ${Math.round(holds)} m3 pit at ${depth} m; ${Math.round(pitV)} m3 was dug`);
  const quarry = { area: 'quarry', pit: { polygon: pitPoly, floor_y: floorY, depth_m: depth, benches: 2, floor_m: [r2(lenA), r2(wide)], rim_m: [r2(lenA + 2 * rimOut), r2(wide + 2 * rimOut)], volume_m3: Math.round(Math.min(pitV, holds)),
    ramp: { from: rampTop.map(r2), grade, length_m: r2(rampLen), width_m: 8, top_y: endY, note: `the quarry road carried on down at 1 in 10 along the pit's near edge; ${r2(Math.max(0, rampLen - lead))} m of it inside the pit, ${r2(Math.min(rampLen, lead))} m cut into the ground before it` },
    feed_m3_to_date: Math.round(P.pOpen.quarry_m3), borrow_m3_to_date: Math.round(Math.max(0, bal)) }, face: 'works away from the road, in 2 m benches' };
  // pads for the player fleet: the fleet spots nearest the zone gate, sintered in order
  const spots = L.landing.fleet_spots.slice().sort((a, b) => Math.hypot(a[0] - L.landing.gate[0], a[1] - L.landing.gate[1]) - Math.hypot(b[0] - L.landing.gate[0], b[1] - L.landing.gate[1]));
  const padsOpen = P.pOpen.pads_14cm, padsEnd = P.pEnd.pads_14cm;
  const pads = spots.slice(0, Math.ceil(padsEnd)).map((s, i) => ({ key: `pad-${i + 1}`, pos: s, status: i + 1 <= Math.floor(padsOpen) ? 'built' : i < padsOpen ? 'partial' : 'planned',
    ...(i < padsOpen && i + 1 > Math.floor(padsOpen) ? { done: +(padsOpen - i).toFixed(2) } : {}), slab_m: 0.14, side_m: 36.4 }));
  const placements = L.placements.map((p) => ({ ...p }));
  for (const pd of pads.filter((p) => p.status === 'built')) placements.push({ key: pd.key, file: 'landing-pad.json', pos: pd.pos, rot_y: 0, district: 'fleet-field', status: 'built' });
  for (const pd of pads) graded.push({ id: `pad-${pd.key.slice(4)}`, kind: 'pad', polygon: [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => [r2(pd.pos[0] + a * 18.2), r2(pd.pos[1] + b * 18.2)]),
    status: pd.status === 'built' ? 'done' : pd.status, ...(pd.done ? { done: pd.done } : {}), sintered_m: 0.14, note: 'graded, then sintered to a 14 cm slab' });
  // every pallet deck that came off the ships, stacked ten high on the laydown grid
  const stacks = Math.ceil(fleet.pallets / 10);
  L.yard_slots.slice(0, stacks).forEach((s, i) => placements.push({ key: `decks-${i + 1}`, file: 'pallet-stack.json', pos: s, rot_y: L.core.phi, district: 'cargo',
    decks: Math.min(10, fleet.pallets - i * 10) }));
  // ships and what they carried
  // The ships' cargo (the founders' hardware, the manifest) was all brought out by sol 3 and installed by
  // sol 15. Each ship also landed with the rest of its payload in stores (spares, consumables, cable and
  // tools, not modelled as designs: the manifest's "left over" mass), and the ships stand as the base's
  // warehouses: three of them, the nearest the gate, are open on the opening day and their stores are
  // being brought out pallet by pallet as the works draw on them. (So the scene's three ships at the
  // drop are stores runs, months after the cargo itself, and the cargo yard's decks are the cargo's.)
  const byGate = placements.filter((p) => p.file === 'starship.json').sort((a, b) => Math.hypot(a.pos[0] - L.landing.gate[0], a.pos[1] - L.landing.gate[1]) - Math.hypot(b.pos[0] - L.landing.gate[0], b.pos[1] - L.landing.gate[1]));
  const open = new Set([0, 2, 5].map((i) => byGate[i]?.key));
  const ships = placements.filter((p) => p.file === 'starship.json').map((p) => {
    const s = fleet.ships[p.ship - 1], storesKg = Math.max(0, Math.round(STARSHIP.payload_kg - s.mass_kg));
    return { placement: p.key, pos: p.pos, heading_deg: p.rot_y, door: 'the bay door (+X of the ship design) faces the zone gate', cargo_kg: Math.round(s.mass_kg),
      cargo: 'all brought out by sol 3', stores_kg: storesKg,
      stores: open.has(p.key) ? 'open: stores being brought out to the yard as the works need them' : 'closed: stores aboard',
      pallets: s.pallets.map((l) => ({ slot: l.slot, mass_kg: Math.round(l.mass_kg), items: l.items.map((r) => ({ file: r.file, qty: r.qty })) })) };
  });
  const heaps = heapsAtOpening(site, P, quarry, bal);
  const machines = machinesAtOpening(site, P, placements, quarry, pads, ships);
  const links = L.links.map((l) => {
    const t = l.type === 'road' ? taskOf(l.id) : T.find((x) => (x.parts || []).includes(l.id));
    return { ...l, ...(t ? status(t.id) : { status: 'done' }) };
  });
  const areas = L.areas.map((a) => (a.kind === 'stockpile' && a.id.startsWith('stockpile-') ? { ...a, heaps: heaps.filter((h) => h.area === a.id).map((h) => h.id), volume_m3: heaps.filter((h) => h.area === a.id).reduce((x, h) => x + h.volume_m3, 0) } : a));
  const perSol = P.perSol;
  return {
    format: 'adf-site/2', site,
    note: 'Season 0 base v2: the approved master plan with the core as a compact town (round 2, base 4). placements and links are in the shapes docs/API.md gives; areas in the shape of server/test/fixtures/land/site-areas.json; everything else is extra, described in docs below.',
    frame: 'site frame: origin at the site centre, +X east, +Z south, metres; rot_y counter-clockwise seen from above, 0 points a design\'s +X east',
    datum: 'heights (y, h0, floor_y, crest_y, profile) are shared/terrain ground heights at this site, metres; a placement\'s or machine\'s y is the ground under its middle once the layout\'s pads are graded',
    docs: {
      core: 'the town: a0 is the avenue\'s start, phi its heading (deg, counter-clockwise from east), plaza_at which end the plaza is, view the line down the avenue from the plaza',
      graded: 'district_floor and plaza: planes with a tolerance, falling at most 2 in 100; platform and sintered_floor: pads every building stands on, trimmed on their district floor\'s own plane (on_floor: neither proud of the floor nor in a hollow of it), or level where they stand alone, and then pads whose banks meet share one height (levelled_with); reactor_pit: an eight-sided pit floor, its shield ring (berms) standing clear of the pit\'s rim; all of it is ground in shared/terrain, written by tools/mars/layout.mjs',
      marks: 'painted on graded ground, nothing standing: the cargo yard\'s laydown grid (slot centres), the depot apron\'s parking bays',
      heaps: 'tipped heaps at the angle of repose (34 deg): centre, radius_m along the heap, radius_w_m across, height_m, volume_m3, the stockpile area they lie in, heading_deg of their long axis',
      reserve: 'area kind district with reserve: true: surveyed and staked for the next blocks, beacons at the corners, no grading, no paint',
      machines: 'where each founder machine is on the opening day and what it does; y is the ground height (the scene works out the tilt)',
      views: 'suggested camera targets (yaw: compass bearing from target to camera); the scene composes its own views from the layout (client/src/scenes/mars/index.js, composeViews)',
      spares: 'flown and kept in the storage row, not installed (placements with stored: spare); reels with stored: laid hold the drums of cable already laid',
    },
    landing_utc: SEASON0.landing_utc, opening_utc: SEASON0.opening_utc, sols_landing_to_opening: +openSol.toFixed(1),
    concept: L.concept, core: L.core, town: L.town,
    placements, links, areas, graded, berms, marks: L.marks, heaps, quarry,
    landing: { zone: 'landing-zone', gate: L.landing.gate, ships, fleet_spots: L.landing.fleet_spots, pads,
      note: 'The three open ships are stores runs: their cargo came out by sol 3; the rest of each payload (spares, consumables, cable, tools) stays aboard and is brought out as the works need it.' },
    solar: { rows: L.solar.rows, per_row: L.solar.per_row, pitch_m: L.solar.pitch_m, aisles: L.solar.aisles ?? [] },
    lamps: placements.filter((p) => p.file === 'lamp-post.json').map((p) => p.pos),
    beacons: placements.filter((p) => p.file === 'beacon.json').map((p) => p.pos),
    machines,
    views: viewsOf(L, placements),
    spares: SPARES[site] || {},
    power: {
      installed: { solar_peak_W: Math.round(man['fold-array'] * design('fold-array').s.perf.solar_W), reactors_W: man['reactor-unit'] * 40000, battery_Wh: Math.round(P.batWh + P.plant.batLzWh),
        compute_W: Math.round(man['data-centre'] * design('data-centre').s.perf.compute_W), process_W: Math.round(P.procMax), pavers_W: P.paverW },
      to_opening_MWh: Object.fromEntries(Object.entries(P.accOpen).map(([k, v]) => [k, mwh(v)])),
      last_sol_before_opening: perSol[Math.floor(openSol) - 1] && { solar_MWh: +(perSol[Math.floor(openSol) - 1].solar / 1e6).toFixed(1), reactors_MWh: +(perSol[Math.floor(openSol) - 1].nuclear / 1e6).toFixed(1), dark_h: perSol[Math.floor(openSol) - 1].dark_h },
    },
    works: { tasks: T.map((t) => ({ id: t.id, what: t.what, machine: t.type, qty: Math.round(t.qty), unit: t.unit, machine_h: Math.round(t.work), start_sol: t.start === null ? null : +t.start.toFixed(1), end_sol: t.end === null ? null : +t.end.toFixed(1), ...status(t.id) })) },
    unresolved: L.notes,
  };
}

/**
 * Heaps on the opening day, from what was dug: run-of-quarry feed waiting
 * behind the feed bins (EST: ten sols of the plants' take), the kilns' dry
 * tailings (all the feed processed to date less its water, bulked by a
 * quarter), and spoil when the earthworks cut more than they filled. Tipped
 * at 34 degrees; a heap too big for its area is laid as a row of cones.
 */
function heapsAtOpening(site, P, quarry, bal) {
  const { L, T, openSol } = P, notes = L.notes;
  const rho = MARS.regolith_density, tan = Math.tan(34 * Math.PI / 180);
  const plantStart = T.find((t) => t.id === 'install-plant').end ?? openSol;
  const fed = P.pOpen.feed_kg, perSol = fed / Math.max(1, openSol - plantStart);
  const want = [
    { material: 'feed', area: 'stockpile-feed', volume: 10 * perSol / rho },
    { material: 'tailings', area: 'stockpile-tailings', volume: Math.max(0, fed - P.pOpen.water_kg) / rho * 1.25 },
  ];
  if (L.spoil?.heaped_m3 > 0 && L.areas.some((a) => a.id === 'stockpile-spoil')) want.push({ material: 'spoil', area: 'stockpile-spoil', volume: L.spoil.heaped_m3 * 1.25 });
  const out = [];
  for (const h of want) {
    if (h.volume < 1) continue;
    const ar = L.areas.find((a) => a.id === h.area);
    let poly = ar.polygon;
    const [p0, p1, , p3] = poly;
    const lu = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]), lv = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
    const long = lu >= lv, la = long ? lu : lv, lb = long ? lv : lu;
    const ax = long ? [(p1[0] - p0[0]) / lu, (p1[1] - p0[1]) / lu] : [(p3[0] - p0[0]) / lv, (p3[1] - p0[1]) / lv];
    // cones no higher than a hauler tips (4 m) and at most 0.42 of the area's width across, in rows
    // across the area as tools/mars/layout.mjs lays them; as many as the volume needs, all a little shrunk to it
    const rMax = Math.min(4 / tan, 0.42 * lb), da = 1.15 * rMax, dc = 1.3 * rMax;
    const na = Math.max(1, Math.floor((la - 2.2 * rMax) / da) + 1), nc = Math.max(1, Math.floor((lb - 2.2 * rMax) / dc) + 1);
    const cone = (rr) => 7 / 24 * Math.PI * rr * rr * rr * tan;   // a cone whose top slumped round (works.js heapShape): 7/8 of the sharp one
    let n = Math.min(na * nc, Math.max(1, Math.ceil(h.volume / cone(rMax))));
    const r = Math.min(rMax, Math.cbrt(h.volume / n / cone(1)));
    const ac = [-ax[1], ax[0]];
    const mid = [(poly[0][0] + poly[2][0]) / 2, (poly[0][1] + poly[2][1]) / 2];
    const cells = [];
    for (let i = 0; i < na; i++) for (let j = 0; j < nc; j++) cells.push([(i - (na - 1) / 2) * da, (j - (nc - 1) / 2) * dc]);
    if (h.volume > na * nc * cone(rMax)) notes.push(`${h.area}: ${Math.round(h.volume)} m3, the area holds ${Math.round(na * nc * cone(rMax))} m3 in 4 m heaps`);
    for (let i = 0; i < n; i++) {
      const [s, t] = cells[i];
      const c = [r2(mid[0] + ax[0] * s + ac[0] * t), r2(mid[1] + ax[1] * s + ac[1] * t)];
      const v = cone(r);
      out.push({ id: `heap-${h.material}-${i + 1}`, material: h.material, area: h.area, centre: c, radius_m: r2(r), radius_w_m: r2(r), height_m: r2(r * tan), volume_m3: Math.round(v),
        heading_deg: r2(Math.atan2(-ax[1], ax[0]) * 180 / Math.PI) });
    }
  }
  return out;
}

/** Suggested camera views: down the avenue from the plaza, the landing zone, the reactors, the solar field. */
function viewsOf(L, placements) {
  const c = L.core, bearing = (from, to) => r2((Math.atan2(to[0] - from[0], -(to[1] - from[1])) * 180 / Math.PI + 360) % 360);
  const dir = c.view.toward, plaza = c.view.from;
  // camera above the plaza's outer edge, looking down the avenue at a point 110 m along it
  const target = [r2(plaza[0] + dir[0] * 110), r2(plaza[1] + dir[1] * 110)];
  const cam = [plaza[0] - dir[0] * 40, plaza[1] - dir[1] * 40];
  const reactors = placements.filter((p) => p.file === 'reactor-unit.json').map((p) => p.pos);
  const rc = [r2(reactors.reduce((a, p) => a + p[0], 0) / reactors.length), r2(reactors.reduce((a, p) => a + p[1], 0) / reactors.length)];
  const sp = L.solar.polygon, sc = [r2((sp[0][0] + sp[2][0]) / 2), r2((sp[0][1] + sp[2][1]) / 2)];
  return {
    base: { target, yaw: bearing(target, cam), pitch: 7, dist: r2(Math.hypot(target[0] - cam[0], target[1] - cam[1])), at: target, r: 300, note: 'from above the plaza down the avenue: a street, the far landmark closing it' },
    landing: { target: L.landing.centre.map(r2), yaw: bearing(L.landing.centre, L.landing.gate), pitch: 8, dist: 800, at: L.landing.centre.map(r2), r: 520 },
    reactors: { target: rc, yaw: bearing(rc, c.plaza), pitch: 14, dist: 300, at: rc, r: 300 },
    solar: { target: sc, yaw: bearing(sc, c.plaza), pitch: 14, dist: 420, at: sc, r: 190 },
  };
}

/**
 * Where each founder machine is on the opening day and the job it keeps
 * doing. A third of the fleet is home, lined up in the depot apron's bays
 * and charging; one carrier and one handler stand at each of the three ships
 * the scene shows unloading (the three nearest the gate: first, third and
 * sixth, as base.js picks them); the rest work the quarry, the fleet field,
 * the pads and the solar field.
 */
function machinesAtOpening(site, P, placements, quarry, pads, ships) {
  const { L, man } = P;
  const out = [];
  const pos = (k) => placements.find((p) => p.key === k)?.pos;
  const near = (p, dx = 0, dz = 0) => [r2(p[0] + dx), r2(p[1] + dz)];
  const count = {};
  const add = (file, at, job, extra = {}) => { count[file] = (count[file] || 0) + 1; out.push({ key: `${file.replace('.json', '')}-${count[file]}`, file, pos: at.map(r2), rot_y: 0, deployed: true, battery_fraction: 0.8, job, ...extra }); };
  const pit = quarry.pit.polygon, pitC = [(pit[0][0] + pit[2][0]) / 2, (pit[0][1] + pit[2][1]) / 2];
  // in the pit's own frame: s along it from the ramp's end toward the working face, t across
  const pA = Math.hypot(pit[1][0] - pit[0][0], pit[1][1] - pit[0][1]), pB = Math.hypot(pit[3][0] - pit[0][0], pit[3][1] - pit[0][1]);
  const pd = [(pit[1][0] - pit[0][0]) / pA, (pit[1][1] - pit[0][1]) / pA], pn = [(pit[3][0] - pit[0][0]) / pB, (pit[3][1] - pit[0][1]) / pB];
  const inPit = (sa, t) => [r2(pit[0][0] + pd[0] * sa + pn[0] * t), r2(pit[0][1] + pd[1] * sa + pn[1] * t)];
  // one pair works the face on the pit floor; the other strips the next bench on the ground beyond the far rim
  const quarrySpots = [
    { badger: inPit(pA - 4.2, 3), mule: inPit(pA - 5.2, 7.2), face: inPit(pA + 2, 3) },
    { badger: inPit(pA + 11, 3.2), mule: inPit(pA + 12, 8.7), face: inPit(pA + 5, 3.2) },
  ];
  const bins = placements.filter((p) => p.file === 'feed-bin.json');
  const nextPad = pads.find((p) => p.status !== 'built') || pads.at(-1);
  const spots = L.landing.fleet_spots, gate = L.landing.gate, hubLz = pos('hub-lz');
  // the depot apron's bays, nearest the depots' doors first
  const bays = (L.marks.find((m) => m.id === 'parking-bays')?.bays || []).slice();
  const depots = placements.filter((p) => p.file === 'depot.json').map((p) => p.pos);
  const dc = depots.length ? [depots.reduce((a, p) => a + p[0], 0) / depots.length, depots.reduce((a, p) => a + p[1], 0) / depots.length] : gate;
  let bay = 0;
  const home = (file, job, frac) => { const b = bays[bay++] || dc; const d = depots.slice().sort((a, c) => Math.hypot(a[0] - b[0], a[1] - b[1]) - Math.hypot(c[0] - b[0], c[1] - b[1]))[0] || dc; add(file, b, job, { route: [d.map(r2)], parked: true, battery_fraction: frac, at: 'depot apron' }); };
  // the three ships shown unloading
  const sorted = ships.slice().sort((a, b) => Math.hypot(a.pos[0] - gate[0], a.pos[1] - gate[1]) - Math.hypot(b.pos[0] - gate[0], b.pos[1] - gate[1]));
  const working = [0, 2, 5].map((i) => sorted[i]).filter(Boolean);
  const atShip = working.map((s) => {
    const h = s.heading_deg * Math.PI / 180, d = [Math.cos(h), -Math.sin(h)], n = [Math.sin(h), Math.cos(h)];
    // the crane sets a pallet down 9.3 m out from the ship's axis on the door side
    const drop = [s.pos[0] + d[0] * 9.3, s.pos[1] + d[1] * 9.3];
    return { s, drop, handler: [drop[0] + d[0] * 4 + n[0] * 9, drop[1] + d[1] * 4 + n[1] * 9], carrier: [drop[0] + d[0] * 15, drop[1] + d[1] * 15] };
  });
  // Badgers: two feed the plant from the quarry, two cut fleet-field aprons, the rest home
  for (let i = 0; i < man.excavator; i++) {
    if (i < 2) add('excavator.json', quarrySpots[i].badger, i ? 'Quarry: strip the next 2 m bench back from the far rim and load the Mule beside it (transfer), then cut again.' : 'Quarry: cut the face at the end of the pit floor and load the Mule beside it (transfer), then cut again.', { route: [quarrySpots[i].face], partner: `hauler-${i + 1}` });
    else if (i < 4) { const s = spots[20 + (i - 2) * 6] || spots.at(-1); add('excavator.json', near(s, -30, 0), 'Fleet field: cut and fill the next 60 m apron for a player ship, loading the Mule beside it.', { route: [s], partner: `hauler-${i + 1}` }); }
    else home('excavator.json', 'Home: charging in a depot bay between shifts.', 0.35 + 0.1 * (i % 3));
  }
  for (let i = 0; i < man.hauler; i++) {
    if (i < 2) { const b = bins[i % bins.length].pos; add('hauler.json', quarrySpots[i].mule, 'Haul loop: take a load from the Badger in the quarry, drive up the ramp and the quarry road into the stockpile yard, tip it by the feed bin, return.', { route: [quarrySpots[i].face, b] }); }
    else if (i < 4) { const s = spots[20 + (i - 2) * 6] || spots.at(-1); add('hauler.json', near(s, -30, 12), 'Haul cut from the apron being built to the low side of the next one and tip it there.', { route: [s] }); }
    else home('hauler.json', 'Home: charging in a depot bay between shifts.', 0.4 + 0.1 * (i % 3));
  }
  for (let i = 0; i < man.grader; i++) {
    const s = spots[Math.min(spots.length - 1, 8 + i * 4)];
    if (i < 3) add('grader.json', near(s, 0, -30), i === 0 ? 'Grade the pad ahead of the pavers: trim the next 36 m square to its profile.' : 'Grade the next fleet-field apron and the track to it, then compact it with passes.', { route: [s] });
    else home('grader.json', 'Home: charging in a depot bay; out again at the next shift to trim the town\'s streets.', 0.5);
  }
  for (let i = 0; i < man.paver; i++) {
    const p = nextPad?.pos || gate;
    if (i < 6) add('paver.json', near(p, -16 + (i % 3) * 16, i < 3 ? -10 : 10), 'Sinter the next landing pad, a 4 m strip at a time, 14 cm thick; recharge at the landing-zone hub when low.', { route: [p, hubLz] });
    else home('paver.json', 'Home: waiting its shift on the pads (the landing-zone trunk carries six at a time).', 0.9);
  }
  for (let i = 0; i < man['cable-layer']; i++) {
    if (i === 0) add('cable-layer.json', near(hubLz, 10, 10), 'Plough cable from the landing-zone hub out to the next pads and aprons.', { route: [hubLz, nextPad?.pos || gate] });
    else home('cable-layer.json', 'Home: a drum change from the storage row, then out to the next run.', 0.7);
  }
  for (let i = 0; i < man.carrier; i++) {
    const w = atShip[i];
    if (w) add('carrier.json', w.carrier, `At ship ${w.s.placement.slice(5)}, open for its stores: wait beside the drop for the handler to set a pallet of spares on, carry it to the cargo yard.`, { route: [gate], ship: w.s.placement, at: 'unloading' });
    // (a fourth carrier works the first open ship with its own carrier, half a round behind it)
    else if (atShip[0]) add('carrier.json', near(atShip[0].carrier, 0, 14), `At ship ${atShip[0].s.placement.slice(5)}, open for its stores: the second carrier on the busiest drop, half a round behind the first.`, { route: [gate], ship: atShip[0].s.placement, at: 'unloading' });
    else home('carrier.json', 'Home: on charge; it relieves a carrier at the ships.', 0.6);
  }
  const rows = placements.filter((p) => p.file === 'fold-array.json');
  for (let i = 0; i < man.handler; i++) {
    const w = atShip[i];
    if (w) add('handler.json', w.handler, `At ship ${w.s.placement.slice(5)}: take the pallet the crane sets down and lift it onto the carrier.`, { route: [w.drop.map(r2)], ship: w.s.placement, at: 'unloading' });
    else { const a = rows[Math.floor(rows.length / 2)].pos; add('handler.json', near(a, 0, 3), 'Clean the solar arrays row by row (brush the panels, check the posts), round the whole field.', { route: [a] }); }
  }
  for (let i = 0; i < man['pathfinder-rover']; i++) add('pathfinder-rover.json', near(spots[40 + i * 10] || spots.at(-1), 0, 0), 'Survey the fleet field: drive the reserved spots, mark boulders, clear small ones with its blade.', { route: spots.slice(40 + i * 10, 50 + i * 10) });
  for (let i = 0; i < man.scout; i++) {
    if (i === 0) home('scout.json', 'Inspection loop: the avenue, the districts and the road to the landing zone, once a sol; parked between loops.', 0.7);
    else add('scout.json', near(pos('hub-reactors'), 20, 20), 'Inspection loop: the reactor road and the reactor field fence line, once a sol.', { route: [pos('hub-reactors')] });
  }
  return out;
}

function summary(site, P, V) {
  const { man, T, openSol, dig, M } = P;
  const L = [];
  const Tn = site[0].toUpperCase() + site.slice(1);
  const t1 = (kg) => (kg / 1000).toFixed(1);
  L.push(`# ${Tn}: Season 0 base v2, works and power`, '');
  L.push(`Landing ${SEASON0.landing_utc.slice(0, 10)} (one value in tools/base/config.mjs), opening ${SEASON0.opening_utc.slice(0, 10)}: ${openSol.toFixed(1)} sols. Real sun at the site for those dates.`, '');
  L.push('## Machine rates (shared/sim/model.js on each design)', '');
  L.push('| machine | loose m/s | graded m/s | work rate |', '|---|--:|--:|---|');
  L.push(`| Badger | ${M.excavator.v_loose.toFixed(2)} | ${M.excavator.v_road.toFixed(2)} | ${(M.excavator.cut.undisturbed.m3PerSecond * 3600).toFixed(0)} m3/h in the cut, ${dig.badger_m3_h.toFixed(0)} m3/h over a real cycle |`);
  L.push(`| Mole 1 | ${M['pathfinder-rover'].v_loose.toFixed(2)} | ${M['pathfinder-rover'].v_road.toFixed(2)} | ${dig.mole_m3_h.toFixed(1)} m3/h over a real cycle |`);
  L.push(`| Mule | ${M.hauler.v_loose.toFixed(2)} (loaded ${M.hauler.drive(M.hauler.model.hopper_kg, false).speed_mps.toFixed(2)}) | ${M.hauler.v_road.toFixed(2)} | ${M.hauler.model.hopper_m3.toFixed(1)} m3 a load |`);
  L.push(`| Grader | ${M.grader.v_loose.toFixed(2)} | ${M.grader.v_road.toFixed(2)} | ${dig.grader_m2_h.toFixed(0)} m2/h trimmed (2 passes) |`);
  L.push(`| Carrier | ${M.carrier.v_loose.toFixed(2)} (with a pallet ${M.carrier.drive(16670, false).speed_mps.toFixed(2)}) | ${M.carrier.v_road.toFixed(2)} | one pallet a trip |`);
  L.push(`| Cable layer | ${M['cable-layer'].v_loose.toFixed(2)} | ${M['cable-layer'].v_road.toFixed(2)} | ${(M['cable-layer'].cut.undisturbed.speed_mps * 3600 / 2).toFixed(0)} m/h of 0.6 m slot (2 passes) |`);
  L.push('');
  L.push('## Works', '', '| work | quantity | machine | machine-h | sols | by opening |', '|---|--:|---|--:|---|---|');
  for (const t of T) L.push(`| ${t.what} | ${Math.round(t.qty).toLocaleString('en-US')} ${t.unit} | ${M[t.type]?.name || t.type} | ${Math.round(t.work)} | ${t.start?.toFixed(0) ?? '-'} to ${t.end?.toFixed(0) ?? '-'} | ${P.at(t.id, openSol) >= 1 ? 'done' : `${(100 * P.at(t.id, openSol)).toFixed(0)}%`} |`);
  L.push('');
  const A = P.accOpen, E = P.acc;
  // against the layout this one replaced, when its site file is kept in <OUT_DIR>/old
  let before = null;
  try { before = JSON.parse(fs.readFileSync(path.join(OUT, 'old', `site-${site}.json`), 'utf8')).works.tasks; } catch { /* none kept */ }
  if (before) {
    L.push('## Earthworks against the previous layout', '', '| work | unit | before | now | change |', '|---|---|--:|--:|--:|');
    const tot = { m3: [0, 0], m2: [0, 0] };
    // (the berms raised from surplus cut are the same berms: counted with the ditch-fed ones)
    const alias = { 'blast-berms-spoil': 'blast-berms' }, now = new Map();
    for (const t of T.filter((x) => ['m3', 'm2'].includes(x.unit))) { const id = alias[t.id] || t.id; const o = now.get(id) || { what: t.what, unit: t.unit, qty: 0 }; o.qty += t.qty; if (id === t.id) o.what = t.what; now.set(id, o); }
    for (const [id, t] of now) {
      const b = before.find((x) => x.id === id); if (!b) continue;
      tot[t.unit][0] += b.qty; tot[t.unit][1] += t.qty;
      L.push(`| ${id === 'blast-berms' ? 'Raise the blast berms (from borrow ditches or the surplus cut)' : t.what} | ${t.unit} | ${Math.round(b.qty).toLocaleString('en-US')} | ${Math.round(t.qty).toLocaleString('en-US')} | ${b.qty ? `${Math.round(100 * (t.qty - b.qty) / b.qty)}%` : '-'} |`);
    }
    for (const u of ['m3', 'm2']) L.push(`| all ${u === 'm3' ? 'cut, fill and heaped' : 'trimmed'} | ${u} | ${Math.round(tot[u][0]).toLocaleString('en-US')} | ${Math.round(tot[u][1]).toLocaleString('en-US')} | ${Math.round(100 * (tot[u][1] - tot[u][0]) / tot[u][0])}% |`);
    L.push('');
  }
  L.push('## Power', '', '| | value |', '|---|--:|');
  L.push(`| Solar, clear noon | ${(V.power.installed.solar_peak_W / 1e6).toFixed(2)} MW (${man['fold-array']} fold arrays) |`);
  L.push(`| Reactors | ${(V.power.installed.reactors_W / 1e6).toFixed(2)} MW day and night (${man['reactor-unit']} x 40 kWe) |`);
  const PL = P.plant;
  L.push(`| Batteries | ${(P.batWh / 1e6).toFixed(1)} MWh at the main hub (${man['battery-bank'] - PL.lzBanks} banks)${PL.lzBanks ? `, ${(PL.batLzWh / 1e6).toFixed(1)} MWh by the landing-zone hub for the pavers (${PL.lzBanks})` : ''} |`);
  L.push(`| Compute | ${(V.power.installed.compute_W / 1e3).toFixed(0)} kW (${man['data-centre']} data centres) |`);
  L.push(`| Plants at full rate | ${(P.procMax / 1e3).toFixed(0)} kW: ${(PL.ch4Max).toFixed(1)} kg of methane an hour at ${P.kWhPerCH4.toFixed(1)} kWh/kg (${man['prop-electrolyser']} propellant set${man['prop-electrolyser'] === 1 ? '' : 's'} of ${(PL.setW / 1e3).toFixed(0)} kW, ${PL.ch4PerSet.toFixed(1)} kg/h each; ${man['regolith-intake']} regolith set${man['regolith-intake'] === 1 ? '' : 's'} of ${(PL.regW / 1e3).toFixed(0)} kW, ${PL.waterPerReg.toFixed(1)} kg of water an hour each) |`);
  L.push(`| Hubs | ${V.placements.filter((p) => p.file === 'power-hub.json' && p.stored !== 'spare').length} modules of ${(EST.hub.rating_W / 1e6).toFixed(1)} MW (${(100 * EST.hub.eff).toFixed(1)}%): solar ${(PL.solarCapW / 1e6).toFixed(0)} MW, landing zone ${(PL.lzCapW / 1e6).toFixed(0)} MW |`);
  L.push(`| Generated, landing to opening | solar ${mwh(A.solar)} MWh, reactors ${mwh(A.nuclear)} MWh (at the main hub's bus) |`);
  L.push(`| Used, landing to opening | compute and keep-warm ${mwh(A.firm)} MWh (short ${mwh(A.firm_short)}), plants ${mwh(A.process)}, machines ${mwh(A.charge)}, pavers ${mwh(A.paver)}, unused ${mwh(A.curtailed)} MWh; hub converters' heat ${mwh(A.losses)} MWh |`);
  L.push('');
  L.push('| sols from landing | date | solar MWh/sol | reactors MWh/sol | dark h | pavers MWh/sol |', '|--:|---|--:|--:|--:|--:|');
  for (let i = 0; i < P.perSol.length; i += 30) { const s = P.perSol[i]; L.push(`| ${i} | ${s.t} | ${(s.solar / 1e6).toFixed(1)} | ${(s.nuclear / 1e6).toFixed(1)} | ${s.dark_h} | ${(s.paver / 1e6).toFixed(1)} |`); }
  L.push('');
  const fc = V.power.installed;
  // night: the firm load at the main hub's bus (through the district converters) against the reactors' net output
  const nVeh = ['excavator', 'hauler', 'grader', 'paver', 'cable-layer', 'carrier', 'handler', 'pathfinder-rover', 'scout'].reduce((a, k) => a + (man[k] || 0), 0);
  const warmW = RATE.keepwarm_plant_frac[site] * (P.procMax + fc.compute_W) + RATE.keepwarm_vehicle_W[site] * nVeh;
  const nightLoad = (fc.compute_W + warmW + P.auxW + P.lightsW + PL.coldW) / PL.HUB;
  const rxNet = PL.rxNet(man['reactor-unit']), use = P.batWh * EST.battery_dod, gap = nightLoad - rxNet;
  const D = PL.day, dark = P.perSol[Math.floor(P.openSol) - 1]?.dark_h ?? 12;
  if (D.solar) L.push(`Day (the sunniest hour of the sol before the opening, at the main hub's bus): solar ${(D.solar / 1e6).toFixed(2)} MW (the field gave ${(D.solar_dc / 1e6).toFixed(2)} MW; each solar hub module ran at ${(D.solar_hub_in / Math.max(1, PL.solarCapW / EST.hub.rating_W) / 1e6).toFixed(2)} MW and shed ${(D.hub_heat_solar_W / 1e3).toFixed(0)} kW) and reactors ${(D.reactors / 1e3).toFixed(0)} kW went to the firm load ${(D.firm / 1e3).toFixed(0)} kW, plants ${(D.process / 1e3).toFixed(0)} kW, machines ${(D.charge / 1e3).toFixed(0)} kW, batteries ${(D.to_batteries / 1e3).toFixed(0)} kW and pavers ${(D.pavers / 1e3).toFixed(0)} kW; ${(D.unused / 1e3).toFixed(0)} kW was not used.`, '');
  L.push(`Night: firm load ${(nightLoad / 1e3).toFixed(0)} kW at the bus (compute ${(fc.compute_W / 1e3).toFixed(0)}, keep-warm ${(warmW / 1e3).toFixed(0)} for plant and ${nVeh} machines, controls and links ${(P.auxW / 1e3).toFixed(0)}, lamps ${(P.lightsW / 1e3).toFixed(1)}, tank cryocoolers ${(PL.coldW / 1e3).toFixed(0)}) against ${(rxNet / 1e3).toFixed(0)} kW from the reactors; ${gap <= 0 ? 'the reactors carry it alone, with the batteries spare' : `the main hub's batteries (${(use / 1e6).toFixed(1)} MWh usable) cover the ${(gap / 1e3).toFixed(0)} kW gap for ${(use * Math.sqrt(EST.battery_round_trip) / gap).toFixed(0)} hours against a ${dark} h night`}.`, '');
  {
    // a dust storm: solar near 10% for 30 sols (EST.storm_solar), the plants and pavers stopped
    const clear = P.perSol[Math.floor(P.openSol) - 1]?.solar ?? 0, stormW = clear * EST.storm_solar / SOL_H;
    const sGap = nightLoad - rxNet - stormW, dcBus = design('data-centre').s.perf.compute_W * (1 + RATE.keepwarm_plant_frac[site]) / PL.HUB;
    const stormH = 30 * SOL_H, held = sGap <= 0 || sGap * stormH <= use * Math.sqrt(EST.battery_round_trip);
    L.push(`Storm: solar near ${100 * EST.storm_solar}% for 30 sols gives about ${(stormW / 1e3).toFixed(0)} kW averaged over the sol; with the reactors ${(rxNet / 1e3).toFixed(0)} kW against the firm load ${(nightLoad / 1e3).toFixed(0)} kW (plants and pavers stopped), ${sGap <= 0 ? 'the base holds its firm load' : held ? `the ${(sGap / 1e3).toFixed(0)} kW gap takes ${(sGap * stormH / 1e6).toFixed(1)} of the main batteries' ${(use / 1e6).toFixed(1)} MWh over the storm` : `${Math.ceil((sGap - use * Math.sqrt(EST.battery_round_trip) / stormH) / dcBus)} of ${man['data-centre']} data centre(s) must stop (the ${(sGap / 1e3).toFixed(0)} kW gap would empty the main batteries in ${(use / sGap).toFixed(0)} hours)`}.`, '');
  }
  L.push('## What the sols buy', '', '| | by opening | 240 sols later |', '|---|--:|--:|');
  const p0 = P.pOpen, p1 = P.pEnd;
  L.push(`| Earthworks, cables, installs | all done by sol ${Math.max(...T.filter((t) => t.end !== null).map((t) => t.end)).toFixed(0)} | |`);
  L.push(`| Landing pads, 14 cm sintered | ${p0.pads_14cm.toFixed(1)} | ${p1.pads_14cm.toFixed(1)} |`);
  L.push(`| Methane, t | ${t1(p0.CH4_kg)} | ${t1(p1.CH4_kg)}${P.fullSol !== null ? ` (tanks full on sol ${P.fullSol.toFixed(0)})` : ''} |`);
  L.push(`| Oxygen, t | ${t1(p0.O2_kg)} | ${t1(p1.O2_kg)} |`);
  L.push(`| Water made, t | ${t1(p0.water_kg)} | ${t1(p1.water_kg)} |`);
  L.push(`| Quarry dug for feed, m3 | ${Math.round(p0.quarry_m3)} | ${Math.round(p1.quarry_m3)} |`);
  L.push(`| Compute delivered, MWh | ${Math.round(p0.compute_MWh)} | ${Math.round(p1.compute_MWh)} |`);
  L.push('');
  return L.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  for (const site of process.argv.slice(2).length ? process.argv.slice(2) : ['jezero', 'korolev']) {
    const P = programme(site);
    const V = assemble(site, P);
    // (ADF_SITE_OUT: write the site file somewhere else, to try a change without touching content/season0.)
    fs.writeFileSync(path.join(process.env.ADF_SITE_OUT || CONTENT, `site-${site}.json`), JSON.stringify(V, null, 1) + '\n');
    const S = summary(site, P, V);
    fs.writeFileSync(`${OUT}/summary-${site}.md`, S + '\n');
    fs.writeFileSync(`${OUT}/works-${site}.json`, JSON.stringify({ site, rates: RATE, dig: P.dig, hours_per_sol: P.hours, tasks: V.works.tasks, power: V.power, products_open: P.pOpen, products_end: P.pEnd, tanks_full_sol: P.fullSol,
      per_sol: P.perSol.map((s) => ({ sol: s.sol, date: s.t, solar_MWh: +(s.solar / 1e6).toFixed(2), reactors_MWh: +(s.nuclear / 1e6).toFixed(2), dark_h: s.dark_h, process_MWh: +(s.process / 1e6).toFixed(2), paver_MWh: +(s.paver / 1e6).toFixed(2), short_MWh: +(s.short / 1e6).toFixed(2) })) }, null, 1));
    console.log(S);
  }
}
