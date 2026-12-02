// Numbers for the Season 0 v2 plan: design stats (cargo-v2 computeDesign),
// SUPERSEDED for Season 0 v2 (gate-2 plan only): see layout2.mjs, works2.mjs, render2.mjs and tools/content/fleet.mjs.
// ship loading (the cargo-v2 packer), sun (marstime.js) and an hourly power
// dispatch. Imported by budget.mjs and works.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeDesign, computePart, expandParts } from '/tmp/adf-r2/cargo/shared/design.js';
import { STARSHIP, PALLET, MARS, SITES } from '/tmp/adf-r2/cargo/shared/constants.js';
import { packLoad, PALLET_LOAD } from '/tmp/adf-r2/cargo/server/packer.js';
import { sunAtSite } from '/tmp/adf-r2/cargo/shared/marstime.js';
import { SKETCHES } from './sketches.mjs';
import { EST, LEGACY_STOWED } from './config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTENT = path.resolve(here, '../../content/season0');
export const OUT = '/tmp/adf-r2/maps';
export { STARSHIP, PALLET, MARS };

// ---------------------------------------------------------------- catalog

function powerOf(design) {
  // Draw by kind of part, from computePart (the game's own numbers).
  const out = { motor_W: 0, compute_W: 0, light_W: 0, wheel_W: 0, scoop_W: 0 };
  for (const p of expandParts(design)) {
    const c = computePart(p);
    if (p.type === 'motor') out.motor_W += c.power_W;
    if (p.type === 'computer') out.compute_W += c.power_W;
    if (p.type === 'starlink') out.compute_W += c.power_W;
    if (p.type === 'light') out.light_W += c.power_W;
    if (p.type === 'wheel') out.wheel_W += c.power_W;
    if (p.type === 'scoop') out.scoop_W += c.power_W;
  }
  return out;
}

function entry(key, design, extra) {
  const stats = computeDesign(design);
  if (!stats.ok) throw new Error(`${key}: ${stats.errors.join('; ')}`);
  const fluids = Object.values(stats.perf.tank_contents_kg || {}).reduce((a, b) => a + b, 0);
  const local = stats.parts.filter((p) => design.parts[p.index]?.material === 'regolith').reduce((a, p) => a + p.mass_kg, 0);
  const shipped = stats.mass_kg - fluids - local;
  const stowed = stats.states?.stowed ?? stats;
  return {
    key, name: design.name, kind: design.kind, stats, design,
    mass_kg: stats.mass_kg, shipped_kg: shipped, local_kg: local, fluids_kg: fluids,
    size: stats.bbox.size, power: powerOf(design), perf: stats.perf, cost_J: stats.cost_J,
    pack: { size: stowed.bbox.size, center: stowed.bbox.min.map((m, i) => m + stowed.bbox.size[i] / 2), hull: stowed.hull, design, parts_count: stats.parts_count },
    ...extra,
  };
}

let CAT;
export function catalog() {
  if (CAT) return CAT;
  CAT = {};
  for (const [key, s] of Object.entries(SKETCHES)) {
    const e = entry(key, s.design, { source: 'new', role: s.role, target_stowed: s.stowed });
    e.pack = { size: s.stowed };                 // packed as its target box
    CAT[key] = e;
  }
  for (const f of fs.readdirSync(CONTENT).filter((f) => f.endsWith('.json') && !f.startsWith('site-'))) {
    const key = f.replace(/\.json$/, '');
    const design = JSON.parse(fs.readFileSync(path.join(CONTENT, f), 'utf8'));
    const e = entry(key, design, { source: 'legacy', file: f });
    if (LEGACY_STOWED[key]) { e.pack = { size: LEGACY_STOWED[key].size }; e.stowed_note = LEGACY_STOWED[key].note; }
    CAT[key] = e;
  }
  return CAT;
}

// ---------------------------------------------------------------- loading

const item = (e, qty) => ({ design_id: e.key, qty, mass_kg: e.shipped_kg, ...e.pack });
const fitsIn = (envelope, loads) => {
  const { failures } = packLoad(loads, envelope);
  return failures.length === 0;
};
const merge = (loads, e, n = 1) => {
  const out = loads.map((l) => ({ ...l }));
  const hit = out.find((l) => l.design_id === e.key);
  if (hit) hit.qty += n; else out.push(item(e, n));
  return out;
};
const massOf = (loads) => loads.reduce((a, l) => a + l.qty * l.mass_kg, 0);

/** Load a manifest { key: qty } into ships. Returns ships [{ mode, loads|pallets }]. */
export function loadShips(manifest, opts = {}) {
  const cat = catalog();
  const pool = Object.entries(manifest).map(([k, q]) => ({ e: cat[k], left: q })).filter((p) => p.left > 0);
  const palletable = (e) => fitsIn(PALLET_LOAD, [item(e, 1)]);
  const bayOnly = pool.filter((p) => !palletable(p.e));
  for (const p of bayOnly) if (!fitsIn(STARSHIP, [item(p.e, 1)])) throw new Error(`${p.e.key} fits neither a pallet nor the bay`);
  const ships = [];
  // 1. Each bay-only item opens a full-bay ship; top it up with whatever else packs.
  bayOnly.sort((a, b) => b.e.shipped_kg - a.e.shipped_kg);
  for (const p of bayOnly) {
    while (p.left > 0) {
      let loads = [item(p.e, 1)]; p.left--;
      // same item again if it packs
      while (p.left > 0 && fitsIn(STARSHIP, merge(loads, p.e))) { loads = merge(loads, p.e); p.left--; }
      ships.push({ mode: 'bay', loads });
    }
  }
  const rest = pool.filter((p) => !bayOnly.includes(p)).sort((a, b) => b.e.shipped_kg - a.e.shipped_kg);
  const topUp = () => {
    // Fill the room left in full-bay ships with pallet items, heaviest first.
    for (const s of ships) for (const p of rest) {
      while (p.left > 0 && massOf(merge(s.loads, p.e)) <= STARSHIP.payload_kg && fitsIn(STARSHIP, merge(s.loads, p.e))) { s.loads = merge(s.loads, p.e); p.left--; }
    }
  };
  if (opts.topUp !== false) topUp();
  // 2. Pallets, first fit by decreasing mass.
  const pallets = [];
  for (const p of rest) {
    while (p.left > 0) {
      let placed = false;
      for (const pl of pallets) {
        const next = merge(pl, p.e);
        if (massOf(next) <= PALLET.payload_kg && fitsIn(PALLET_LOAD, next)) { pl.length = 0; pl.push(...next); placed = true; break; }
      }
      if (!placed) pallets.push([item(p.e, 1)]);
      p.left--;
    }
  }
  pallets.sort((a, b) => massOf(b) - massOf(a));
  for (let i = 0; i < pallets.length; i += PALLET.count) ships.push({ mode: 'pallets', pallets: pallets.slice(i, i + PALLET.count) });
  return ships.map((s, i) => {
    const loads = s.mode === 'bay' ? s.loads : s.pallets.flat();
    const kg = loads.reduce((a, l) => a + l.qty * l.mass_kg, 0);
    const counts = {};
    for (const l of loads) counts[l.design_id] = (counts[l.design_id] || 0) + l.qty;
    return {
      n: i + 1, mode: s.mode, mass_kg: kg, counts,
      ...(s.mode === 'pallets' && { pallets: s.pallets.map((pl) => ({ mass_kg: massOf(pl), counts: Object.fromEntries(pl.map((l) => [l.design_id, l.qty])) })) }),
    };
  });
}

// ---------------------------------------------------------------- sun

const D2R = Math.PI / 180;
/**
 * Irradiance on panels per hour, as a fraction of the game's 500 W/m2 rating.
 * Beam: top-of-atmosphere 586 W/m2 at 1.5237 AU, attenuated exp(-tau m).
 * Diffuse: 45% of what the beam loses reaches the ground as isotropic sky
 * light (EST); a panel sees (1 + cos tilt) / 2 of it. Terrain horizon cuts the beam.
 */
export function sunSeries(site, startMs, hours, { horizon } = {}) {
  const { lat, lon } = SITES[site];
  const tau = EST.tau[site];
  const out = [];
  const c22 = Math.cos(22 * D2R), s22 = Math.sin(22 * D2R);
  for (let h = 0; h < hours; h++) {
    const t = startMs + h * 3600e3;
    const s = sunAtSite(lat, lon, t);
    const el = s.elevation;
    if (el <= 0) { out.push({ t, el, az: s.azimuth, tilt: 0, tower: 0, flat: 0 }); continue; }
    const m = 1 / Math.max(Math.sin(el * D2R), Math.sin(1 * D2R));
    const toa = 586 * (1.5237 / s.sunDistanceAU) ** 2;
    const lit = !(horizon && el < horizon(s.azimuth));
    const beam = lit ? toa * Math.exp(-tau * m) : 0;
    const diffH = toa * Math.sin(el * D2R) * 0.45 * (1 - Math.exp(-tau * m));
    const [, u, so] = s.dir;
    const tilt = (beam * Math.max(0, u * c22 + so * s22) + diffH * (1 + c22) / 2) / 500;
    let tw = 0;
    for (let k = 0; k < 12; k++) for (let f = 0; f < 3; f++) {
      const a = (k * 10 + f * 120) * D2R;
      tw += beam * Math.max(0, Math.cos(el * D2R) * Math.cos(s.azimuth * D2R - a)) + diffH * 0.5;
    }
    tw = tw / 36 / 500;            // per unit of the tower's rating (three faces at normal sun)
    out.push({ t, el, az: s.azimuth, tilt, tower: tw, flat: (beam * Math.max(0, u) + diffH) / 500 });
  }
  return out;
}

// ---------------------------------------------------------------- loads

export function installed(site, manifest) {
  const cat = catalog();
  const n = (k) => manifest[k] || 0;
  const P = (k) => cat[k].power;
  const vehicles = ['excavator', 'hauler', 'grader', 'paver', 'cable-layer', 'carrier', 'handler', 'pathfinder-rover', 'scout'].reduce((a, k) => a + n(k), 0);
  const solar_tilt_W = n('fold-array') * cat['fold-array'].perf.solar_W;
  const solar_tower_W = n('solar-tower') * cat['solar-tower'].perf.solar_W;
  const reactor_W = n('reactor-unit') * cat['reactor-unit'].perf.reactor_W;
  const battery_Wh = n('battery-bank') * cat['battery-bank'].perf.battery_Wh;
  const compute_W = n('data-centre') * cat['data-centre'].perf.compute_W;
  const prop_W = n('propellant-plant') * (P('propellant-plant').motor_W + P('propellant-plant').compute_W);
  const regolith_W = n('regolith-plant') * (P('regolith-plant').motor_W + P('regolith-plant').compute_W);
  const paver_W = n('paver') * P('paver').motor_W;
  const aux_W = n('feed-bin') * (P('feed-bin').motor_W + P('feed-bin').compute_W)
    + n('power-hub') * P('power-hub').compute_W + n('depot') * P('depot').compute_W + n('reactor-unit') * P('reactor-unit').compute_W;
  const light_W = ['lamp-post', 'power-hub', 'depot', 'reactor-unit', 'regolith-plant', 'propellant-plant', 'data-centre']
    .reduce((a, k) => a + n(k) * P(k).light_W, 0);
  const plant_W = prop_W + regolith_W + compute_W + aux_W;
  const keepwarm_W = EST.keepwarm_frac[site] * plant_W + EST.keepwarm_vehicle_W[site] * vehicles;
  return { vehicles, solar_tilt_W, solar_tower_W, reactor_W, battery_Wh, compute_W, prop_W, regolith_W, paver_W, aux_W, light_W, keepwarm_W };
}

/**
 * Hourly dispatch over `sols` sols ending at launch. Priorities: firm loads
 * (compute, keep-warm, aux, lights at night) > propellant chain > vehicle
 * charging > battery > pavers. The propellant chain runs at night only while
 * the battery is above 40%. Returns energies in J and a per-sol trace.
 */
export function dispatch(site, manifest, { sols, launchMs, chargeJ_per_sol = 0, chargeSols = Infinity, solarScale = 1, horizon } = {}) {
  const I = installed(site, manifest);
  const hours = Math.round(sols * MARS.sol_s / 3600);
  const start = launchMs - hours * 3600e3;
  const sun = sunSeries(site, start, hours, { horizon });
  const derate = (1 - EST.soiling) * (1 - EST.conversion);
  const rx = I.reactor_W * (1 - 0.03);            // trunk loss, checked against the cable plan in works.mjs
  const cap = I.battery_Wh * 3600 * EST.battery_dod;
  let soc = cap * 0.6;
  const acc = { solar: 0, nuclear: 0, firm: 0, firm_short: 0, process: 0, charge: 0, charge_short: 0, paver: 0, curtailed: 0, battery_loss: 0, hours_full_compute: 0 };
  const perSol = [];
  let solAcc = null, hourInSol = 0;
  const hPerSol = MARS.sol_s / 3600;
  const chargePerHour = chargeJ_per_sol / MARS.sol_s;   // W, averaged over the sol, served when there is power
  let chargeDebt = 0;
  const procMax = I.prop_W + I.regolith_W;
  for (let h = 0; h < hours; h++) {
    const s = sun[h];
    const solar = (I.solar_tilt_W * s.tilt + I.solar_tower_W * s.tower) * derate * solarScale;
    const night = s.el < 0;
    let avail = solar + rx;
    acc.solar += solar * 3600; acc.nuclear += rx * 3600;
    const firm = I.compute_W + I.keepwarm_W * (night ? 1 : 0.5) + I.aux_W + (night ? I.light_W : 0);
    // firm
    let short = 0;
    if (avail >= firm) avail -= firm;
    else { const need = (firm - avail) / EST.battery_round_trip ** 0.5; const got = Math.min(need, soc / 3600); soc -= got * 3600; short = (need - got) * EST.battery_round_trip ** 0.5; avail = 0; }
    acc.firm += (firm - short) * 3600; acc.firm_short += short * 3600;
    if (short <= 1e-6) acc.hours_full_compute++;
    // propellant chain
    let proc = Math.min(procMax, avail);
    avail -= proc;
    if (proc < procMax && soc > 0.4 * cap) {
      const extra = Math.min(procMax - proc, (soc - 0.4 * cap) / 3600 * EST.battery_round_trip ** 0.5);
      soc -= extra / EST.battery_round_trip ** 0.5 * 3600; proc += extra;
    }
    acc.process += proc * 3600;
    // charging (debt carries over within the sol)
    if (h < chargeSols * hPerSol) chargeDebt += chargePerHour;
    const ch = Math.min(chargeDebt, avail);
    chargeDebt -= ch; avail -= ch; acc.charge += ch * 3600;
    // battery
    const room = (cap - soc) / 3600 / EST.battery_round_trip ** 0.5;
    const toBat = Math.min(room, avail);
    soc += toBat * EST.battery_round_trip ** 0.5 * 3600; avail -= toBat;
    acc.battery_loss += toBat * (1 - EST.battery_round_trip ** 0.5) * 3600;
    // pavers
    const pav = Math.min(I.paver_W, avail);
    avail -= pav; acc.paver += pav * 3600;
    acc.curtailed += avail * 3600;
    // per-sol trace
    if (!solAcc) solAcc = { solar: 0, paver: 0, process: 0, firm_short: 0, t: s.t };
    solAcc.solar += solar * 3600; solAcc.paver += pav * 3600; solAcc.process += proc * 3600; solAcc.firm_short += short * 3600;
    if (++hourInSol >= hPerSol) { perSol.push(solAcc); solAcc = null; hourInSol -= hPerSol; acc.charge_short += chargeDebt * 3600; chargeDebt = 0; }
  }
  if (solAcc) perSol.push(solAcc);
  acc.hours = hours; acc.sols = sols;
  return { installed: I, acc, perSol, start, sunNightHours: sun.filter((s) => s.el < 0).length };
}
