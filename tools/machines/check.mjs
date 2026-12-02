#!/usr/bin/env node
// The founder fleet over a simulated sol, checked against what is physically true.
//
//   node tools/machines/check.mjs [--hours 24.66] [--from 2026-11-27T00:00:00Z] [--out data/machines]
//
// Both sites are seeded from content/season0 into a throwaway database and the
// engine is stepped ten seconds at a time (tools/machines/lab.mjs). Every event
// the engine stores is read as it is made, so every plan is seen whole. Fails
// (exit 1) unless all of these hold:
//
//  1 routes   No leg of any plan passes through the keep-out of something that
//             stands, crosses ice, or goes over a bank or a drop: the ground
//             under each axle, read from the engine every metre, never rises or
//             falls faster than the design climbs empty on graded ground, over
//             two metres. (The engine's own test of each axle, the belly, grade
//             and roll has passed these legs already.) A digger in its own cut is exempt.
//  2 bites    No cut, fill, tip or slab lands where something stands: nothing
//             fixed inside the bite's footprint, no other machine standing
//             still on the cut itself when it lands.
//  3 waits    No machine with a program goes longer than IDLE_S without
//             driving or working, no single engine wait is longer than WAIT_S,
//             and none stops with a reason other than its job being done
//             (`done`, or `at_grade` for a square that is on its plane).
//             A wait for power when the banks are empty is counted apart and
//             may last until the sun is up (POWER_S).
//  4 soil     What left the ground is in a hopper, in a bin, used by a plant,
//             or back on the ground: cut = heaps + hoppers + bins + fed, to a
//             litre; a slab settles by the stated share of its thickness.
//  5 energy   In every hour the charge the machines take is bounded by the
//             generation available, and by the opening bank levels plus what
//             that hour's generation can deliver after storage losses.
//
// Writes check.md (the tables) and tracks-<site>.json (for tools/machines/map.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openLab, ROOT } from './lab.mjs';
import { ECON } from '../../shared/constants.js';
import { computeDesign } from '../../shared/design.js';
import { machineModel } from '../../shared/sim/model.js';
import { unpackPlan } from '../../shared/sim/state.js';
import { stateAt } from '../../shared/sim/index.js';
import { intersectsCircle } from '../../shared/sim/route.js';
import { biteBounds } from '../../shared/ground.js';
import { SINTER } from '../../shared/sim/soil.js';
import { sunAtSite } from '../../shared/marstime.js';
import { slopeLimit } from '../../shared/sim/model.js';
const climbs = new Map();
/** The steepest a design climbs, empty, on graded ground (the engine's own figure). */
const climbOf = (file) => { if (!climbs.has(file)) climbs.set(file, slopeLimit(modelOf(file), 0, 'graded')); return climbs.get(file); };

const opt = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const HOURS = Number(opt('hours', 24.66)), START = Date.parse(opt('from', '2026-11-27T00:00:00Z')), OUT = opt('out', path.join(ROOT, 'data/machines'));
const SITES = ['jezero', 'korolev'];
const IDLE_S = 3700, WAIT_S = 1810, POWER_S = 15 * 3600, STEP_MS = 10000;
fs.mkdirSync(OUT, { recursive: true });

const models = new Map();
const modelOf = (file) => {
  if (!models.has(file)) { const d = JSON.parse(fs.readFileSync(path.join(ROOT, 'content/season0', file))); models.set(file, machineModel(computeDesign(d), d)); }
  return models.get(file);
};
const layouts = Object.fromEntries(SITES.map((s) => [s, JSON.parse(fs.readFileSync(path.join(ROOT, `content/season0/site-${s}.json`)))]));
const fixed = {}, files = {};
for (const site of SITES) {
  fixed[site] = layouts[site].placements.map((p) => ({ key: p.key, x: p.pos[0], z: p.pos[1], r: modelOf(p.file).structure_radius_m }));
  files[site] = new Map(layouts[site].machines.map((m) => [`season0-${site}-machine-${m.key}`, m.file]));
}

let cpu = 0, turns = 0, longestTurn = 0, longestStep = 0;
const dir = fs.mkdtempSync(path.join(OUT, 'adf-check-'));
const lab = await openLab({ dir, start: START, quiet: true, onTurn: (ms, _n, c, step) => { cpu += c; turns++; longestTurn = Math.max(longestTurn, ms); longestStep = Math.max(longestStep, step); } });
await lab.to(START + 1000);
const sizeOf = () => ['adf.db', 'adf.db-wal'].reduce((n, f) => n + (fs.existsSync(path.join(dir, f)) ? fs.statSync(path.join(dir, f)).size : 0), 0);
const dbStart = sizeOf();
cpu = 0; turns = 0; longestTurn = 0; longestStep = 0;

const fails = [], note = (kind, text) => { if (fails.length < 400) fails.push(`${kind}: ${text}`); };
const S = Object.fromEntries(SITES.map((site) => [site, {
  since: 0, rows: new Map(), plans: 0, legs: 0, cutLegs: 0, legM: 0, bites: { dig: 0, dump: 0, grade: 0, pave: 0 }, pending: [], events: 0, bytes: 0, regionBytes: new Map(),
  idle: new Map(), longestIdle: new Map(), longestWait: new Map(), powerWait: new Map(), act: new Map(), tracks: {}, hours: [], stops: new Map(), spent_J: 0,
}]));
const short = (id) => id.replace(/^season0-\w+-machine-/, '');
const hourOf = (t) => Math.floor((t - START) / 3600000);
const hourRow = (site, t) => (S[site].hours[hourOf(t)] ??= { generated_J: 0, storage_J: 0, spent_J: 0, charging: 0, waitingPower: 0, samples: 0 });

// The rectangles the programs dig, with the room a Badger turns in beside them.
const cuts = Object.fromEntries(SITES.map((site) => [site, layouts[site].machines.flatMap((m) => JSON.stringify(m.program ?? []).match(/"kind":"dig","from":\[[-\d.,]+\],"to":\[[-\d.,]+\]/g) ?? [])
  .map((text) => { const [x0, z0, x1, z1] = text.match(/-?[\d.]+/g).map(Number); return [Math.min(x0, x1) - 8, Math.min(z0, z1) - 8, Math.max(x0, x1) + 8, Math.max(z0, z1) + 8]; })]));
const inCut = (site, p) => cuts[site].some((b) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3]);
function height(site, x, z) { return lab.world.scan(site, [x, z], 1, 0.25).cells[0]; }

function checkPlan(site, row, time) {
  const st = S[site], file = files[site].get(row.id), radius = modelOf(file).radius_m;
  let plan;
  try { plan = unpackPlan(row.plan, row.state); } catch (e) { note('plan', `${row.id}: ${e.message}`); return; }
  st.plans++;
  for (const s of plan) {
    if (s.bite) {
      st.bites[s.bite.kind]++;
      const box = biteBounds(s.bite);
      // Nothing fixed inside what the bite may disturb.
      for (const k of fixed[site]) {
        const nx = Math.max(box[0], Math.min(box[2], k.x)), nz = Math.max(box[1], Math.min(box[3], k.z));
        if (Math.hypot(nx - k.x, nz - k.z) < Math.min(k.r, 2)) note('bite', `${short(row.id)} ${s.bite.kind} at ${s.bite.x},${s.bite.z} reaches ${k.key}`);
      }
      st.pending.push({ time: s.t1, id: row.id, bite: s.bite });
    }
    if (s.start.pos === s.end.pos || s.kind === 'waiting' || s.kind === 'paused') continue;
    const points = [s.start.pos, ...(s.legs ? s.legs.map(([, x, z]) => [x, z]) : [s.end.pos])];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (L < 1e-6) continue;
      st.legs++; st.legM += L;
      for (const k of fixed[site]) {
        const clearance = k.r + radius - 0.01;
        if (!intersectsCircle(a, b, k.x, k.z, clearance)) continue;
        // The engine lets a machine that stands inside a keep-out drive out of it, and no other way.
        const away = (a[0] - k.x) * (b[0] - a[0]) + (a[1] - k.z) * (b[1] - a[1]);
        if (!(Math.hypot(a[0] - k.x, a[1] - k.z) < clearance && away >= 0)) note('route', `${short(row.id)} ${s.kind} ${a.map((v) => v.toFixed(1))} -> ${b.map((v) => v.toFixed(1))} passes ${k.key}`);
      }
      // Its own cut is the one place a digger goes down a face, on the ramp the engine keeps for it.
      if (s.kind === 'dig' || s.kind === 'grade' || inCut(site, a) && inCut(site, b)) { st.cutLegs++; continue; }
      // Under each axle (the engine stands a machine on each axle and on its belly): the ground there, read
      // every metre, may not rise or fall faster than the design climbs empty on graded ground, measured over
      // two metres, with a tenth of a metre for the reading's grain.
      const model = modelOf(file), ux = (b[0] - a[0]) / L, uz = (b[1] - a[1]) / L, n = Math.max(1, Math.ceil(L));
      const axles = model.wheelbase_m > 0 ? model.axles : [0], limit = climbOf(file), half = (model.track_m || 0) / 2;
      for (const off of axles) {
        const hs = [];
        let bad = false;
        for (let j = 0; j <= n && !bad; j++) {
          // (an axle's height: the mean of its two wheels' ground, as the engine stands it)
          const x = a[0] + (b[0] - a[0]) * j / n + ux * off, z = a[1] + (b[1] - a[1]) * j / n + uz * off;
          const [hl, material] = height(site, x - uz * half, z + ux * half), [hr, mr] = height(site, x + uz * half, z - ux * half), h = (hl + hr) / 2;
          if (material === 'ice' || mr === 'ice') { note('route', `${short(row.id)} on ice at ${x.toFixed(1)},${z.toFixed(1)}`); bad = true; break; }
          hs.push(h);
          if (j >= 2 && Math.abs(h - hs[j - 2]) > limit * 2 * L / n + 0.1) { note('route', `${short(row.id)} ${s.kind}: under an axle the ground changes by ${Math.abs(h - hs[j - 2]).toFixed(2)} m in ${(2 * L / n).toFixed(1)} m at ${x.toFixed(1)},${z.toFixed(1)}`); bad = true; }
        }
        if (bad) break;
      }
    }
  }
}

function readEvents(site, now) {
  const st = S[site];
  for (;;) {
    const page = lab.world.changes(site, st.since);
    if (page.reset) { note('events', `${site}: the log was trimmed past the reader (since ${st.since})`); st.since = page.seq; break; }
    for (const event of page.events) {
      st.events++;
      const text = JSON.stringify(event);
      st.bytes += text.length + 40;
      for (const row of event.things ?? []) {
        if (row.kind !== 'machine') continue;
        const before = st.rows.get(row.id);
        st.rows.set(row.id, row);
        if (row.plan?.length && row.plan_seq !== before?.plan_seq) checkPlan(site, row, event.time);
        if (row.status === 'stopped' && row.reason !== 'cancelled') st.stops.set(row.id, { reason: row.reason, at: ((event.time - START) / 3600000).toFixed(2) });
      }
      if (event.energy) {
        const h = hourRow(site, event.time);
        if (event.energy.spent_J) { h.spent_J += event.energy.spent_J; st.spent_J += event.energy.spent_J; }
        if (event.energy.drawn_J) { h.generated_J += event.energy.generated_J; h.storage_J += event.energy.storage_J; }
      }
    }
    st.since = page.through;
    if (!page.more) break;
  }
}

const WORK = new Set(['drive', 'dig', 'dump', 'transfer', 'grade', 'sinter', 'charge', 'discharge']);
// Waits for a source: its round under way, its sun, its storage, or (bank_queue) a bank about to be discharged into.
const POWER_WAITS = ['charger_empty', 'solar_night', 'charger_queue', 'charger_busy', 'bank_queue'];
function sample(site, now) {
  const st = S[site];
  const states = new Map();
  for (const [id, row] of st.rows) {
    if (!files[site].has(id)) continue;
    const s = stateAt(row, now), key = short(id);
    states.set(id, s);
    (st.tracks[key] ??= []).push([+s.pos[0].toFixed(1), +s.pos[1].toFixed(1), s.activity]);
    const has = row.status === 'running' || row.status === 'waiting' || row.status === 'paused';
    const label = row.status === 'stopped' ? 'stopped:' + row.reason : row.status === 'idle' ? 'no orders' : s.activity === 'waiting' ? 'waiting:' + (row.waiting?.reason ?? currentReason(row, now)) : s.activity;
    const a = st.act.get(key) ?? {};
    a[label] = (a[label] ?? 0) + 1;
    st.act.set(key, a);
    if (!has) continue;
    const reason = s.activity === 'waiting' ? row.waiting?.reason ?? currentReason(row, now) : null;
    const power = POWER_WAITS.includes(reason);
    if (WORK.has(s.activity)) { st.idle.set(id, 0); st.powerWait.set(id + ':run', 0); continue; }
    if (power) {
      const run = (st.powerWait.get(id + ':run') ?? 0) + STEP_MS / 1000;
      st.powerWait.set(id + ':run', run);
      st.powerWait.set(id, Math.max(st.powerWait.get(id) ?? 0, run));
      hourRow(site, now).waitingPower++;
      continue;
    }
    const idle = (st.idle.get(id) ?? 0) + STEP_MS / 1000;
    st.idle.set(id, idle);
    st.longestIdle.set(id, Math.max(st.longestIdle.get(id) ?? 0, idle));
    if (s.activity === 'charge') hourRow(site, now).charging++;
  }
  hourRow(site, now).samples++;
  // Bites that have just landed: was anything standing on the cut?
  while (st.pending.length && st.pending[0].time <= now) st.pending.shift();
  st.pending.sort((a, b) => a.time - b.time);
  for (const item of st.pending) {
    if (item.time > now + STEP_MS) break;
    const b = item.bite, a = [b.x, b.z], c = [b.x2 ?? b.x, b.z2 ?? b.z], core = b.kind === 'dump' ? 1 : b.radius;
    for (const [id, row] of st.rows) {
      if (id === item.id || !files[site].has(id)) continue;
      const at = stateAt(row, item.time);
      if (at.activity === 'drive' || at.activity === 'dig' || at.activity === 'grade') continue;
      if (intersectsCircle(a, c, at.pos[0], at.pos[1], core + 1)) note('bite', `${short(item.id)} ${b.kind} at ${b.x},${b.z} lands under ${short(id)} standing at ${at.pos.map((v) => v.toFixed(1))}`);
    }
  }
}
function currentReason(row, now) {
  for (const s of row.plan ?? []) if (s.kind === 'waiting' && s.t0 <= now && now < s.t1) return s.reason;
  return row.reason ?? 'planning';
}

// Single engine waits: from each waiting segment as planned.
function waits(site) {
  const st = S[site];
  for (const [id, row] of st.rows) for (const s of row.plan ?? []) {
    if (s.kind !== 'waiting') continue;
    const power = POWER_WAITS.includes(s.reason);
    if (!power) st.longestWait.set(id, Math.max(st.longestWait.get(id) ?? 0, (s.t1 - s.t0) / 1000));
  }
}

const bankIds = Object.fromEntries(SITES.map((site) => [site, layouts[site].placements.filter((p) => p.file === 'battery-bank.json').map((p) => `season0-${site}-key-${p.key}`)]));
const bankLevel = (site) => bankIds[site].reduce((sum, id) => sum + lab.world.get(id).state.battery_Wh, 0);
const levels = Object.fromEntries(SITES.map((site) => [site, [bankLevel(site)]]));

const t0 = performance.now(), END = START + HOURS * 3600000;
for (let t = START + STEP_MS; t <= END; t += STEP_MS) {
  await lab.to(t);
  for (const site of SITES) { readEvents(site, t); sample(site, t); waits(site); }
  if ((t - START) % 3600000 < STEP_MS) for (const site of SITES) levels[site][hourOf(t)] = bankLevel(site);
}
const wall = (performance.now() - t0) / 1000;
const status = lab.world.admin.status();
const final = Object.fromEntries(SITES.map((site) => [site, lab.machines(site)]));
lab.close();
const dbEnd = sizeOf();

// ---- soil
const db = new DatabaseSync(path.join(dir, 'adf.db'), { readOnly: true });
const soil = {};
for (const site of SITES) {
  let cut = 0, fill = 0, settled = 0, hoppers = 0, bins = 0, fed = 0;
  for (const { json } of db.prepare('SELECT json FROM site_tiles WHERE site = ?').all(site)) {
    const { cells, surface = [] } = JSON.parse(json);
    for (let i = 0; i < cells.length; i += 3) { const d = cells[i + 1] * 0.0625; if (d < 0) cut -= d; else fill += d; }
    for (let i = 0; i < surface.length; i += 4) if (surface[i + 2] === 2) settled += surface[i + 3] * (SINTER.density / 1500 - 1) * 0.0625;
  }
  for (const { json } of db.prepare('SELECT json FROM things WHERE json LIKE ?').all(`%"site":"${site}"%`)) {
    const thing = JSON.parse(json), v = thing.state.soil[0] + thing.state.soil[1];
    if (thing.kind === 'placement') bins += v; else hoppers += v;
    fed += thing.fed ?? 0;
  }
  // The stored tiles hold whole plans only; a bite of a plan still running when the clock stopped is in neither, nor yet in a hopper.
  soil[site] = { cut, fill, settled, hoppers, bins, fed, off: fill - cut + settled + hoppers + bins + fed };
  if (Math.abs(soil[site].off) > 0.001) note('soil', `${site}: ${soil[site].off.toFixed(4)} m3 unaccounted for`);
}
db.close();

// ---- energy and waits
const lines = [];
const table = (head, rows) => { lines.push('| ' + head.join(' | ') + ' |', '|' + head.map(() => '---').join('|') + '|', ...rows.map((r) => '| ' + r.join(' | ') + ' |'), ''); };
lines.push(`# Founder machines over a simulated sol`, '', `From ${new Date(START).toISOString()}, ${HOURS} h, both sites, stepped ${STEP_MS / 1000} s at a time (tools/machines/check.mjs).`, '');
for (const site of SITES) {
  const st = S[site], L = layouts[site], info = lab.providers.get(site);
  const solarW = L.power.installed.solar_peak_W, reactorW = L.power.installed.reactors_W;
  lines.push(`## ${site}`, '');
  lines.push(`${st.plans} plans, ${st.legs} legs (${(st.legM / 1000).toFixed(1)} km) and ${Object.entries(st.bites).map(([k, n]) => `${n} ${k}`).join(', ')} bites checked; ${st.cutLegs} more legs were a digger's own moves in and beside its cut, which are not held to the bank rule.`, '');
  const rows = [];
  for (let h = 0; h < Math.ceil(HOURS); h++) {
    const row = st.hours[h] ?? { generated_J: 0, storage_J: 0, spent_J: 0, waitingPower: 0, samples: 1 };
    // Mean of the sun's height over the hour, as the engine reckons generation.
    let sun = 0;
    for (let k = 0; k < 12; k++) sun += Math.max(0, sunAtSite(info.lat, info.lon, START + (h + (k + 0.5) / 12) * 3600000).dir[1]) / 12;
    const ltst = sunAtSite(info.lat, info.lon, START + (h + 0.5) * 3600000).ltst;
    const made = (solarW * sun + reactorW) / 1000, took = row.generated_J / 3.6e6, stored = row.storage_J / 3.6e6;
    if (took > made * 1.02 + 1) note('energy', `${site} hour ${h}: ${took.toFixed(0)} kWh taken as generation, ${made.toFixed(0)} kWh generated for the machines`);
    const fromBanks = Math.max(0, made - took) * ECON.transfer_efficiency;
    if (stored > (levels[site][h] ?? 0) / 1000 + fromBanks * 1.02 + 1) {
      note('energy', `${site} hour ${h}: ${stored.toFixed(0)} kWh taken from storage, ${((levels[site][h] ?? 0) / 1000).toFixed(0)} kWh in the banks and at most ${fromBanks.toFixed(0)} kWh added`);
    }
    rows.push([h, ltst.toFixed(1), (solarW * sun / 1000).toFixed(0), (reactorW / 1000).toFixed(0), made.toFixed(0), took.toFixed(0), stored.toFixed(0), ((levels[site][h] ?? 0) / 1000).toFixed(0), (row.spent_J / 3.6e6).toFixed(0), (row.waitingPower / Math.max(1, row.samples)).toFixed(1)]);
  }
  lines.push('Energy, by hour. The banks receive the full offer of generation and store up to 90% of what they absorb.', '');
  table(['hour', 'local solar time', 'solar kW', 'reactors kW', 'generated kWh', 'charged from generation kWh', 'charged from storage kWh', 'in the banks at the hour kWh', 'spent by machines kWh', 'machines waiting for power'], rows);
  const sv = soil[site];
  lines.push('Soil, m3.', '');
  table(['cut from the ground', 'placed on the ground', 'in hoppers', 'in feed bins', 'used by the plants', 'slab settlement', 'unaccounted'], [[sv.cut.toFixed(2), sv.fill.toFixed(2), sv.hoppers.toFixed(2), sv.bins.toFixed(2), sv.fed.toFixed(2), sv.settled.toFixed(2), sv.off.toFixed(4)]]);
  lines.push('What each machine did (share of the sol), its longest stretch without driving or working, its longest single engine wait, its longest wait for power, and how it ended.', '');
  const mrows = [];
  for (const m of final[site]) {
    const key = short(m.thing.id), a = st.act.get(key) ?? {}, n = Object.values(a).reduce((x, y) => x + y, 0) || 1;
    const idle = st.longestIdle.get(m.thing.id) ?? 0, wait = st.longestWait.get(m.thing.id) ?? 0, pw = st.powerWait.get(m.thing.id) ?? 0;
    const stop = st.stops.get(m.thing.id);
    if (m.program === null && !stop && !layouts[site].machines.find((x) => x.key === key)?.program) { mrows.push([key, 'no orders', '', '', '', 'stands']); continue; }
    if (idle > IDLE_S) note('wait', `${site} ${key}: ${Math.round(idle / 60)} min without driving or working`);
    if (wait > WAIT_S) note('wait', `${site} ${key}: one engine wait of ${Math.round(wait / 60)} min`);
    if (pw > POWER_S) note('wait', `${site} ${key}: ${Math.round(pw / 3600)} h waiting for power`);
    if (m.thing.status === 'stopped' && !['done', 'at_grade', 'paved'].includes(m.thing.reason)) note('stop', `${site} ${key}: stopped, ${m.thing.reason}${stop ? ' at hour ' + stop.at : ''}`);
    mrows.push([key, Object.entries(a).sort((x, y) => y[1] - x[1]).slice(0, 5).map(([k, c]) => `${k} ${Math.round(100 * c / n)}%`).join(', '), Math.round(idle / 60) + ' min', Math.round(wait / 60) + ' min', Math.round(pw / 60) + ' min',
      m.thing.status === 'stopped' ? 'stopped: ' + m.thing.reason : m.thing.status + ', ' + Math.round(100 * m.state.battery_Wh / modelOf(files[site].get(m.thing.id)).battery_Wh) + '% battery']);
  }
  table(['machine', 'activity', 'longest idle', 'longest wait', 'longest wait for power', 'at the end'], mrows);
  fs.writeFileSync(path.join(OUT, `tracks-${site}.json`), JSON.stringify(st.tracks));
}
lines.push('## Limits checked', '', `The ground under an axle steeper than the design climbs empty on graded ground, over two metres along a drive; ${IDLE_S / 60} min without driving or working; a single engine wait of ${WAIT_S / 60} min; ${POWER_S / 3600} h waiting for power.`, '');
lines.push('## The engine\'s own cost for this sol', '');
const events = SITES.reduce((n, s) => n + S[s].events, 0), bytes = SITES.reduce((n, s) => n + S[s].bytes, 0);
table(['scheduler CPU', 'share of a core', 'turns', 'longest turn', 'longest step', 'events', 'event bytes', 'database growth', 'stored tiles'],
  [[`${(cpu / 1000).toFixed(1)} s`, `${(100 * cpu / (HOURS * 3600000)).toFixed(3)}%`, turns, `${longestTurn.toFixed(1)} ms`, `${longestStep.toFixed(1)} ms`, events, `${(bytes / 1e6).toFixed(1)} MB`, `${((dbEnd - dbStart) / 1e6).toFixed(1)} MB`, SITES.map((s) => `${s} ${status.sites[s].tiles}`).join(', ')]]);
lines.push(fails.length ? `## FAILED: ${fails.length}\n\n${fails.slice(0, 80).map((f) => '- ' + f).join('\n')}` : '## All checks passed');
fs.writeFileSync(path.join(OUT, 'check.md'), lines.join('\n') + '\n');
fs.rmSync(dir, { recursive: true, force: true });
console.log(lines.slice(-12).join('\n'));
console.log(`\n${wall.toFixed(0)} s; ${path.join(OUT, 'check.md')}`);
process.exit(fails.length ? 1 : 0);
