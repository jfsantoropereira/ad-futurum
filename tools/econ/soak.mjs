// Soak of the economy engine on a copy of a real backup (docs/ECONOMY.md).
//
//   node tools/econ/soak.mjs [--backup <adf-*.db>] [--data <dir>] [--sols 5]
//        [--kills 2] [--seed <n>] [--src <tree>] [--baseline] [--step-ms 5000]
//
// Copies the backup (default: the newest /home/admin/adf-backups/hourly/adf-*.db)
// to <data>/adf.db and never opens the original. Runs the world of <src> (default:
// the tree this file is in) as server/index.js does (auto scheduler, Season 0
// seeds, the store's meter), on a simulated clock that steps much faster than
// real time, for --sols sols of world time. On the way it is SIGKILLed at a
// random moment, SIGKILLed again inside a turn's meter write (the turn's
// transaction open), and stopped cleanly; each restart comes back after a
// short outage, except the one after the mid-turn kill, which is long enough
// to be recorded as a pause. auditEconomy runs every quarter sol and at the
// end, against the child's own start and against the very first boot.
//
// Prints per site and sol: generated, stored, lost, curtailed, used by kind;
// machines that slept (idle at the 5% floor) or stopped for want of charge;
// time by activity per machine class; bank fill; turn cost. Exits non-zero on
// any audit violation, lost meter row, world error, child crash, or a machine
// stranded at its charger in the last full sol (200+ recharges of 5 Wh or less:
// books that balance with machines that never leave a bank).
//
// It writes about 1 GB of database a simulated sol; --data is emptied of its
// adf.db* first. Typical: 5 sols in 15 to 20 minutes on a loaded host.
//
// --baseline runs a tree without the economy (e.g. 896216f) for turn cost only:
// no meter, no audit, no kills.
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes('--' + name);
const option = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : fallback;
};
const SOL_MS = 88775244;
const out = (message) => writeSync(1, '@@' + JSON.stringify(message) + '\n');

if (flag('child')) await child();
else await parent();

// ---------------------------------------------------------------------------
// The parent: copies the backup, starts, kills and restarts children, and
// prints the report.
async function parent() {
  const src = path.resolve(option('src', path.join(here, '../..')));
  const baseline = flag('baseline');
  const hourly = '/home/admin/adf-backups/hourly';
  const backup = path.resolve(option('backup', path.join(hourly,
    readdirSync(hourly).filter((f) => /^adf-.*\.db$/.test(f)).sort().at(-1))));
  const data = path.resolve(option('data', '/srv/workspaces/personal/scratch/adf-market-data/soak'));
  const sols = Number(option('sols', 5)), kills = baseline ? 0 : Number(option('kills', 2));
  const seed = Number(option('seed', Date.now() % 1e9)), step = Number(option('step-ms', 5000));
  const file = path.join(data, 'adf.db');
  if (path.resolve(backup) === file || backup.startsWith(data + path.sep)) throw new Error('the copy must not be the backup');
  if (!existsSync(path.join(src, 'server/world.js'))) throw new Error('no world in ' + src);
  mkdirSync(data, { recursive: true });
  for (const name of readdirSync(data)) if (/^adf\.db(-wal|-shm)?$|^mark\.json$|^previews$|^soak\.log$/.test(name)) rmSync(path.join(data, name), { recursive: true, force: true });
  copyFileSync(backup, file);
  const random = mulberry(seed);
  const log = path.join(data, 'soak.log');
  writeFileSync(log, '');
  const write = console.log;
  console.log = (...parts) => { write(...parts); writeFileSync(log, parts.join(' ') + '\n', { flag: 'a' }); };
  console.log(`soak: src ${src}\n      backup ${backup} -> ${file}\n      ${sols} sols, step ${step} ms, seed ${seed}${baseline ? ', baseline (no economy)' : ''}`);

  // Restarts, as fractions of the run: a SIGKILL at a random moment, a SIGKILL
  // inside a meter write, then a clean stop. Further kills alternate.
  const stops = [];
  for (let i = 0; i < kills + (kills ? 1 : 0); i++) {
    const at = (i + 0.3 + 0.4 * random()) / (kills + 2);
    const how = i === kills ? 'clean' : i % 2 === 0 ? 'kill' : 'midturn';
    stops.push({ at, how, outage_ms: how === 'midturn' ? 600000 + Math.floor(random() * 600000) : 1000 + Math.floor(random() * 30000) });
  }
  const totals = { turns: [], samples: [], audits: [], errors: [], tables: null, banks: null, cutover: null, children: [] };
  let begin = null, end = null, outage = 0, failed = false;
  for (let run = 0; ; run++) {
    const next = stops[run];
    const env = { ...process.env, ADF_LANDING: 'off', SOAK_RUN: String(run) };
    delete env.ADF_WORLD;
    const childArgs = [fileURLToPath(import.meta.url), '--child', '--src', src, '--data', data, '--step-ms', String(step),
      '--outage-ms', String(outage), ...(baseline ? ['--baseline'] : []), ...(run === 0 ? ['--first'] : []),
      '--end', String(end ?? -1), '--sols', String(sols)];
    if (next?.how === 'midturn') childArgs.push('--block-at', String(Math.round(begin + next.at * (end - begin))));
    const started = performance.now();
    const proc = spawn(process.execPath, childArgs, { cwd: src, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let killed = null, buffer = '', errBuffer = '', delay = null;
    const kill = (why) => {
      if (killed) return;
      killed = why;
      proc.kill('SIGKILL');
    };
    proc.stdout.on('data', (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (!line.startsWith('@@')) { console.log('  child:', line); continue; }
        const message = JSON.parse(line.slice(2));
        if (message.type === 'boot') {
          begin ??= message.time;
          end ??= message.end;
          console.log(`run ${run}: boot at ${iso(message.time)} (sol ${message.sol}), epoch ${message.epoch.slice(0, 8)}, ` +
            `pauses ${message.pauses}, ${message.things} things, opened in ${message.open_ms} ms${message.cutover ? ', CUTOVER from pre-meter data' : ''}`);
          if (message.cutover) totals.cutover = message.cutover;
        } else if (message.type === 'progress') {
          if (next?.how === 'kill' && message.time >= begin + next.at * (end - begin) && !delay) {
            // A random moment, not a turn boundary we chose.
            delay = setTimeout(() => kill('kill'), Math.floor(random() * 400));
          }
          if (next?.how === 'clean' && message.time >= begin + next.at * (end - begin) && !killed) {
            killed = 'clean';
            proc.kill('SIGTERM');
          }
        } else if (message.type === 'blocked') {
          console.log(`run ${run}: blocked inside a meter write at ${iso(message.time)} (${message.rows} rows in an open transaction)`);
          kill('midturn');
        } else if (message.type === 'turns') totals.turns.push(message);
        else if (message.type === 'samples') totals.samples.push(message);
        else if (message.type === 'audit') {
          totals.audits.push(message);
          const bad = message.violations.length;
          if (bad) failed = true;
          console.log(`run ${run}: audit at ${iso(message.time)} (sol ${message.sol}) vs ${message.against}: ` +
            (bad ? `${bad} VIOLATIONS ${JSON.stringify(message.violations.slice(0, 5))}` : 'clean') +
            (message.skipped.length ? ` (skipped: ${message.skipped.join('; ')})` : '') + ` [${message.ms} ms]`);
        } else if (message.type === 'strict') {
          console.log(`run ${run}: strict audit (1 mJ a row, none a second) vs first boot: ${message.count ? message.count + ' over, worst ' + JSON.stringify(message.worst) : 'exact'}`);
        } else if (message.type === 'tables') totals.tables = message;
        else if (message.type === 'banks') totals.banks = message;
        else if (message.type === 'stranded') {
          totals.stranded = message;
          if (message.rows.length) failed = true;
        }
        else if (message.type === 'error') { totals.errors.push(message); failed = true; console.log('run', run, 'ERROR', message.message); }
      }
    });
    proc.stderr.on('data', (chunk) => {
      errBuffer += chunk;
      let i;
      while ((i = errBuffer.indexOf('\n')) >= 0) {
        const line = errBuffer.slice(0, i);
        errBuffer = errBuffer.slice(i + 1);
        if (/ExperimentalWarning|--trace-warnings|^\s*$/.test(line)) continue;
        console.log('  child stderr:', line);
        if (/world stopped machine|world scheduler:|econ meter:|world heartbeat:|Error/.test(line)) {
          totals.errors.push({ run, message: line });
          failed = true;
        }
      }
    });
    const code = await new Promise((resolve) => proc.on('exit', (status, signal) => resolve(signal ?? status)));
    clearTimeout(delay);
    totals.children.push({ run, wall_s: (performance.now() - started) / 1000, ended: killed ?? 'finished', code });
    console.log(`run ${run}: ${killed ? killed === 'clean' ? 'stopped cleanly' : 'SIGKILLed (' + killed + ')' : 'finished'} after ${((performance.now() - started) / 1000).toFixed(1)} s, exit ${code}`);
    if (!killed && code !== 0) { failed = true; totals.errors.push({ run, message: 'child exited ' + code }); break; }
    if (!killed) break;
    if (killed !== 'clean' && code !== 'SIGKILL') { failed = true; totals.errors.push({ run, message: 'child not killed: ' + code }); break; }
    outage = next.outage_ms;
  }
  report(totals, { sols, baseline });
  if (!baseline && !totals.tables) { failed = true; console.log('FAIL: the last run printed no meter tables'); }
  if (totals.stranded?.rows.length) {
    console.log(`\nFAIL: ${totals.stranded.rows.length} machines stranded at a charger in sol ${totals.stranded.sol} (200+ recharges of 5 Wh or less):`);
    for (const r of totals.stranded.rows) console.log(`  ${r.id}: ${r.n} recharges, ${r.hours.toFixed(1)} h`);
  }
  if (!baseline && totals.audits.length < 2) { failed = true; console.log('FAIL: fewer than two audits ran'); }
  console.log(failed ? '\nSOAK FAILED' : '\nSOAK PASSED');
  process.exit(failed ? 1 : 0);
}

function report(totals, { baseline }) {
  const MJ = (mJ) => (mJ / 1e9).toFixed(1);
  if (totals.cutover) {
    console.log('\n== Cutover of the backup: bank energy as stored -> as brought forward at boot (MJ)');
    const groups = new Map();
    for (const row of totals.cutover) {
      const k = row.site + ' ' + row.name.replace(/[- ]?\d+$/, '');
      const g = groups.get(k) ?? { n: 0, before: 0, after: 0, cap: 0, rows: [] };
      g.n++; g.before += row.before_MJ; g.after += row.after_MJ; g.cap += row.cap_MJ; g.rows.push(row);
      groups.set(k, g);
    }
    for (const [k, g] of [...groups].sort()) {
      console.log(`  ${k.padEnd(28)} x${String(g.n).padEnd(3)} ${g.before.toFixed(1)} -> ${g.after.toFixed(1)} of ${g.cap.toFixed(1)}`);
      if (g.n <= 8) for (const r of g.rows) console.log(`      ${r.id.padEnd(34)} ${r.before_MJ.toFixed(1)} -> ${r.after_MJ.toFixed(1)}`);
    }
  }
  if (totals.tables) {
    console.log('\n== Energy by site and sol (MJ; lost = store_loss + charge_loss; curt% of generated; open sol includes unsettled rows)');
    const used = ['drive', 'dig', 'dump', 'grade', 'sinter', 'transfer', 'idle'];
    console.log('  site    sol    generated   stored   lost  curtailed  curt%   direct discharged charge_in | ' + used.join(' ') + ' | gen-identity off mJ');
    for (const { site, sol, kinds, open } of totals.tables.rows) {
      const k = (name) => kinds[name] ?? 0;
      const off = k('generated') - k('stored') - k('store_loss') - k('curtailed') - k('direct');
      console.log(`  ${site.padEnd(7)} ${sol}${open ? '*' : ' '} ${MJ(k('generated')).padStart(10)} ${MJ(k('stored')).padStart(8)} ${MJ(k('store_loss') + k('charge_loss')).padStart(6)} ` +
        `${MJ(k('curtailed')).padStart(10)} ${(k('generated') ? 100 * k('curtailed') / k('generated') : 0).toFixed(1).padStart(5)}% ${MJ(k('direct')).padStart(8)} ${MJ(k('discharged')).padStart(10)} ${MJ(k('charge_in')).padStart(9)} | ` +
        used.map((u) => MJ(k(u))).join(' ') + ` | ${off}`);
    }
  }
  if (totals.samples.length) {
    // Merge samples from all runs: per site and sol, the machines that slept or stopped for want of charge.
    const bySol = new Map(), byClass = new Map();
    for (const { per_sol, per_class } of totals.samples) {
      for (const [k, v] of Object.entries(per_sol)) {
        const into = bySol.get(k) ?? { slept: new Set(), no_charge: new Set(), flat: new Set(), samples: 0 };
        v.slept.forEach((id) => into.slept.add(id));
        v.no_charge.forEach((id) => into.no_charge.add(id));
        v.flat.forEach((id) => into.flat.add(id));
        into.samples += v.samples;
        bySol.set(k, into);
      }
      for (const [k, v] of Object.entries(per_class)) {
        const into = byClass.get(k) ?? { machines: 0, counts: {} };
        into.machines = Math.max(into.machines, v.machines);
        for (const [a, n] of Object.entries(v.counts)) into.counts[a] = (into.counts[a] ?? 0) + n;
        byClass.set(k, into);
      }
    }
    console.log('\n== Machines that slept (idle at or below the 5% floor), stopped for want of charge, or reached empty, per site and sol');
    for (const [k, v] of [...bySol].sort()) {
      console.log(`  ${k}: slept ${v.slept.size} [${[...v.slept].slice(0, 8).join(', ')}${v.slept.size > 8 ? ', ...' : ''}]; ` +
        `stopped no_charge ${v.no_charge.size} [${[...v.no_charge].slice(0, 8).join(', ')}]; at 0 Wh ${v.flat.size} [${[...v.flat].slice(0, 8).join(', ')}]`);
    }
    console.log('\n== Time by activity per machine class (share of samples across the whole run)');
    for (const [k, { machines, counts }] of [...byClass].sort()) {
      const n = Object.values(counts).reduce((a, b) => a + b, 0);
      console.log(`  ${k.padEnd(34)} x${String(machines).padEnd(3)} ` + Object.entries(counts).sort((a, b) => b[1] - a[1])
        .map(([a, c]) => `${a} ${(100 * c / n).toFixed(1)}%`).join(', '));
    }
  }
  if (totals.banks) {
    console.log('\n== Bank fill over the last run (share of samples full >= 99.5%, empty <= 0.5%; min/max fraction)');
    for (const row of totals.banks.rows) {
      console.log(`  ${row.site} ${row.owner.padEnd(8)} ${row.name.padEnd(22)} x${row.count}: full ${(100 * row.full).toFixed(1)}%, empty ${(100 * row.empty).toFixed(1)}%, min ${row.min.toFixed(3)}, max ${row.max.toFixed(3)}`);
    }
  }
  if (totals.turns.length) {
    console.log('\n== Turns');
    let turns = 0, ms = 0, cpu = 0, worst = { ms: 0 }, wall = 0, simulated = 0, jobs = 0, over = 0;
    for (const t of totals.turns) {
      turns += t.turns; ms += t.ms; cpu += t.cpu_ms; wall += t.wall_s; simulated += t.sim_s; jobs += t.jobs; over += t.over_50ms;
      if (t.worst.ms > worst.ms) worst = t.worst;
      console.log(`  run ${t.run} sol ${t.sol} ${t.site ?? ''}: ${t.turns} turns, ${(t.turns / t.wall_s).toFixed(0)} turns/s, mean ${(t.ms / Math.max(1, t.turns)).toFixed(2)} ms, ` +
        `cpu ${(t.cpu_ms / Math.max(1, t.turns)).toFixed(2)} ms, p99 ${t.p99.toFixed(1)} ms, worst ${t.worst.ms.toFixed(1)} ms (${t.worst.jobs} jobs at ${iso(t.worst.time)}), world ${(100 * t.ms / 1000 / t.wall_s).toFixed(0)}% of wall, ` +
        `${(t.sim_s / t.wall_s).toFixed(0)}x real time`);
    }
    console.log(`  total: ${turns} turns, ${jobs} jobs, ${(turns / wall).toFixed(0)} turns/s, mean ${(ms / Math.max(1, turns)).toFixed(3)} ms/turn, ` +
      `turn wall ${(ms / 1000).toFixed(1)} s, turn CPU ${(cpu / 1000).toFixed(1)} s (${(cpu / (simulated / 88775) / 1000).toFixed(2)} s CPU per sol) for ${(simulated / 88775).toFixed(2)} sols (${(ms / (simulated / 88775) / 1000).toFixed(2)} s per sol), worst ${worst.ms.toFixed(1)} ms at ${iso(worst.time)}, ${over} turns over 50 ms`);
  }
  if (totals.errors.length) console.log('\n== Errors\n' + totals.errors.map((e) => '  ' + JSON.stringify(e)).join('\n'));
}

// ---------------------------------------------------------------------------
// The child: one boot of the world, stepped until killed or done.
async function child() {
  const src = path.resolve(option('src'));
  const data = path.resolve(option('data'));
  const baseline = flag('baseline'), first = flag('first');
  const step = Number(option('step-ms', 5000)), outage = Number(option('outage-ms', 0));
  const blockAt = option('block-at') ? Number(option('block-at')) : null;
  const imp = (file) => import(pathToFileURL(path.join(src, file)).href);
  const { openStore } = await imp('server/storage.js');
  const { makeWorld } = await imp('server/world.js');
  const { seedSeason0 } = await imp('server/season0.js');
  const { loadElevation } = await imp('server/elevation.js');
  const { marsTime, solStart: solStartOf } = await imp('shared/marstime.js');
  const { machineModel } = await imp('shared/sim/model.js');
  const { computeDesign, DESIGN_STATS_VERSION } = await imp('shared/design.js');
  const audit = baseline ? null : await imp('server/econ/audit.js');
  const file = path.join(data, 'adf.db');

  // Where the clock stands: just after what the database last saw, plus the outage.
  const peek = new DatabaseSync(file, { readOnly: true });
  const runtime = peek.prepare('SELECT time, observed FROM world_runtime WHERE id = 1').get();
  const latest = peek.prepare('SELECT max(time) AS t FROM site_events').get().t ?? 0;
  peek.close();
  let clock = Math.max(runtime?.observed ?? 0, latest) + outage;
  const ro = new DatabaseSync(file, { readOnly: true });

  const store = openStore(data, 7);
  let world = null, blocked = false;
  const meter = baseline ? undefined : (rows, charges) => {
    if (blockAt !== null && !blocked && world && world.time() >= blockAt && rows.length) {
      blocked = true;
      out({ type: 'blocked', time: world.time(), rows: rows.length });
      // Hold the turn's transaction open until the parent kills us.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    return store.econ.meter(rows, charges);
  };
  const turnLog = [];
  const onTurn = (ms, jobs, cpu) => turnLog.push([ms, jobs, world ? world.time() : clock, cpu]);

  // Banks as the backup holds them, for the cutover report.
  const models = new Map();
  const modelOf = (id) => {
    if (models.has(id)) return models.get(id);
    const design = JSON.parse(ro.prepare('SELECT json FROM designs WHERE id = ?').get(id).json);
    const row = ro.prepare('SELECT stats_json FROM design_stats WHERE design_id = ? AND version = ?').get(id, DESIGN_STATS_VERSION);
    const stats = row ? JSON.parse(row.stats_json) : computeDesign(design);
    const m = stats?.ok ? machineModel(stats, design) : null;
    models.set(id, m);
    return m;
  };
  const rowsOf = () => ro.prepare('SELECT id, site, owner_id, design_id, json FROM things ORDER BY id').all().map((r) => {
    const json = JSON.parse(r.json);
    return { id: r.id, site: r.site, owner: r.owner_id, design_id: r.design_id, kind: json.kind, deployed: json.deployed, name: json.name, json };
  });
  const before = rowsOf();
  const meterStarted = (() => {
    try { return ro.prepare('SELECT meter_time FROM world_sites').all().every((r) => r.meter_time !== null); } catch { return false; }
  })();

  const opened = performance.now();
  const seeds = seedSeason0(store, path.join(src, 'content/season0'));
  world = await makeWorld(store, await loadElevation(src), { now: () => clock, seeds, onTurn, ...(meter && { meter }) });
  const openMs = performance.now() - opened;
  while (world.runTurn()) { /* the seeds and anything due at boot */ }
  const bootTime = world.time();
  const SITES = ['jezero', 'korolev'];
  const end = Number(option('end')) > 0 ? Number(option('end')) : bootTime + Number(option('sols')) * SOL_MS;
  let things = rowsOf();
  const nameOf = new Map(things.map((t) => [t.owner, null]));
  for (const { id, name } of ro.prepare('SELECT id, name FROM players').all()) nameOf.set(id, name);

  let cutover = null;
  if (!baseline && !meterStarted) {
    cutover = [];
    for (const t of before) {
      const m = t.deployed && t.kind === 'placement' && modelOf(t.design_id);
      if (!m || !(m.battery_Wh > 0)) continue;
      const now = world.get(t.id).state.battery_Wh;
      cutover.push({ site: t.site, id: t.id, name: t.name ?? '', before_MJ: t.json.state.battery_Wh * 0.0036, after_MJ: now * 0.0036, cap_MJ: m.battery_Wh * 0.0036 });
    }
  }
  out({ type: 'boot', time: bootTime, sol: marsTime(bootTime).sol, end, epoch: world.epoch, open_ms: Math.round(openMs),
    pauses: store.stage.pauses().length, things: things.length, cutover });

  // ---- The audit ----
  const levels = (site) => {
    const map = new Map();
    for (const t of things) {
      if (t.site !== site) continue;
      const m = modelOf(t.design_id);
      if (!m || !(m.battery_Wh > 0)) continue;
      try { map.set(t.id, world.get(t.id).state.battery_Wh * 3600); } catch { /* gone */ }
    }
    return map;
  };
  const markFile = path.join(data, 'mark.json');
  const toJson = (mark) => JSON.stringify(mark, (k, v) => v instanceof Map ? { __map: [...v] } : v);
  const fromJson = (text) => JSON.parse(text, (k, v) => v && v.__map ? new Map(v.__map) : v);
  let ownMark = null, firstMark = null;
  if (audit) {
    ownMark = audit.markEconomy({ econ: store.econ, world, time: world.time(), levels });
    if (first) writeFileSync(markFile, toJson(ownMark));
    firstMark = fromJson(readFileSync(markFile, 'utf8'));
  }
  function runAudit() {
    if (!audit) return;
    for (const [against, since] of [['this boot', ownMark], ['first boot', firstMark]]) {
      const begun = performance.now(), time = world.time();
      const violations = audit.auditEconomy({ econ: store.econ, world, time, levels, since });
      out({ type: 'audit', time, sol: marsTime(time).sol, against, violations: [...violations], skipped: violations.skipped, ms: Math.round(performance.now() - begun) });
    }
    // For information: the same audit allowing one millijoule a row and nothing a second,
    // to show how far the books are from exact (the audit's own allowance is a millijoule a second).
    const strict = audit.auditEconomy({ econ: store.econ, world, time: world.time(), levels, since: firstMark, tolerance: { second_mJ: 0 } });
    const worst = {};
    for (const v of strict) {
      const off = Math.abs(v.off_mJ ?? 0);
      if (!worst[v.check] || off > worst[v.check].off_mJ) worst[v.check] = { off_mJ: off, n: 0, at: v.thing_id ?? v.owner_id ?? v.site };
    }
    for (const v of strict) if (worst[v.check]) worst[v.check].n++;
    out({ type: 'strict', time: world.time(), count: strict.length, worst });
  }

  // ---- Sampling: what every machine is doing, every five minutes of world time ----
  const perSol = new Map(), perClass = new Map(), bankStats = new Map();
  function sample(time) {
    const sol = marsTime(time).sol;
    for (const t of things) {
      const m = modelOf(t.design_id);
      if (!m) continue;
      let view;
      try { view = world.get(t.id); } catch { continue; }
      const battery = view.state.battery_Wh, thing = view.thing;
      if (t.kind === 'placement') {
        if (!(t.deployed && m.battery_Wh > 0)) continue;
        const key = `${t.site}|${nameOf.get(t.owner) ?? t.owner}|${t.name ?? t.design_id}`;
        const s = bankStats.get(key) ?? { ids: new Set(), n: 0, full: 0, empty: 0, min: 1, max: 0 };
        const f = battery / m.battery_Wh;
        s.ids.add(t.id); s.n++; s.full += f >= 0.995; s.empty += f <= 0.005; s.min = Math.min(s.min, f); s.max = Math.max(s.max, f);
        bankStats.set(key, s);
        continue;
      }
      if (t.kind !== 'machine' || !t.deployed) continue;
      const floor = m.computer && m.aux_W > 0 ? m.battery_Wh * 0.05 : null;
      const current = thing.current;
      let activity;
      if (thing.status === 'paused') activity = 'paused';
      else if (current?.power || current?.kind === 'charge') activity = 'charging';
      else if (thing.status === 'stopped') activity = thing.reason === 'no_charge' ? 'stopped:no_charge' : 'stopped:' + thing.reason;
      else if (thing.status === 'waiting' && ['solar_night', 'charger_empty', 'charger_queue'].includes(thing.reason)) activity = 'waiting:' + thing.reason;
      else if (floor !== null && battery <= floor * (1 + 1e-9) && thing.status !== 'running') activity = 'asleep';
      else if (thing.status === 'running') activity = 'working:' + (current?.kind ?? '?');
      else activity = thing.status + (thing.reason ? ':' + thing.reason : '');
      const key = t.site + ' sol ' + sol;
      const s = perSol.get(key) ?? { slept: new Set(), no_charge: new Set(), flat: new Set(), samples: 0 };
      s.samples++;
      if (activity === 'asleep' || floor !== null && battery <= floor * (1 + 1e-9) && thing.status !== 'running' && activity !== 'charging') s.slept.add(t.id);
      if (activity === 'stopped:no_charge') s.no_charge.add(t.id);
      if (battery <= 1e-6) s.flat.add(t.id);
      perSol.set(key, s);
      const cls = `${t.site} ${t.name?.replace(/[- ]?\d+$/, '') ?? t.design_id}`;
      const c = perClass.get(cls) ?? { ids: new Set(), counts: {} };
      c.ids.add(t.id);
      c.counts[activity] = (c.counts[activity] ?? 0) + 1;
      perClass.set(cls, c);
    }
  }
  function flushSamples() {
    out({ type: 'samples', per_sol: Object.fromEntries([...perSol].map(([k, v]) => [k, { slept: [...v.slept], no_charge: [...v.no_charge], flat: [...v.flat], samples: v.samples }])),
      per_class: Object.fromEntries([...perClass].map(([k, v]) => [k, { machines: v.ids.size, counts: v.counts }])) });
    perSol.clear(); perClass.clear();
  }

  // ---- Turns, by sol ----
  let turnSol = marsTime(bootTime).sol, solWall = performance.now(), solSim = bootTime, run = Number(process.env.SOAK_RUN ?? 0);
  function flushTurns(time) {
    const wall_s = (performance.now() - solWall) / 1000;
    const ms = turnLog.map(([m]) => m).sort((a, b) => a - b);
    let worst = { ms: 0, jobs: 0, time };
    for (const [m, jobs, t] of turnLog) if (m > worst.ms) worst = { ms: m, jobs, time: t };
    out({ type: 'turns', run, sol: turnSol, turns: turnLog.length, ms: ms.reduce((a, b) => a + b, 0), cpu_ms: turnLog.reduce((a, r) => a + (r[3] ?? 0), 0), jobs: turnLog.reduce((a, [, j]) => a + j, 0),
      p99: ms[Math.floor(ms.length * 0.99)] ?? 0, worst, over_50ms: ms.filter((m) => m > 50).length, wall_s, sim_s: (time - solSim) / 1000 });
    turnLog.length = 0;
    solWall = performance.now();
    solSim = time;
  }

  process.on('SIGTERM', () => {
    flushTurns(world.time());
    flushSamples();
    world.close();
    store.close();
    process.exit(0);
  });

  const SAMPLE_MS = 300000, AUDIT_MS = SOL_MS / 4;
  let nextSample = bootTime, nextAudit = bootTime + AUDIT_MS, nextProgress = bootTime, lastSol = marsTime(bootTime).sol;
  runAudit();
  try {
    while (world.time() < end) {
      clock += step;
      while (world.runTurn()) { /* catch up */ }
      const time = world.time();
      const sol = marsTime(time).sol;
      if (sol !== turnSol) { flushTurns(time); turnSol = sol; }
      if (time >= nextSample) { sample(time); nextSample += SAMPLE_MS; }
      if (sol !== lastSol) { things = rowsOf(); lastSol = sol; flushSamples(); }
      if (time >= nextAudit) { runAudit(); flushTurns(time); flushSamples(); nextAudit += AUDIT_MS; }
      if (time >= nextProgress) { out({ type: 'progress', time }); nextProgress += 60000; }
      // Let the heartbeat and the world's own timer run, as they would live.
      if (Math.floor(time / step) % 20 === 0) await yieldTurn();
    }
  } catch (error) {
    out({ type: 'error', message: String(error?.stack ?? error) });
    process.exit(2);
  }
  const time = world.time();
  flushTurns(time);
  flushSamples();
  runAudit();
  if (!baseline) {
    // The meter, per site and sol, with the unsettled rows of the open sols.
    const rows = [];
    const sols = ro.prepare('SELECT DISTINCT site, sol FROM econ_meter ORDER BY site, sol').all();
    const unsettled = new Map();
    for (const site of SITES) for (const r of world.energyNow(site, time)) {
      const k = r.site + '|' + r.sol;
      const kinds = unsettled.get(k) ?? {};
      kinds[r.kind] = (kinds[r.kind] ?? 0) + r.mJ;
      unsettled.set(k, kinds);
    }
    const keys = new Set([...sols.map((r) => r.site + '|' + r.sol), ...unsettled.keys()]);
    for (const k of [...keys].sort()) {
      const [site, sol] = k.split('|');
      const kinds = {};
      for (const r of ro.prepare('SELECT kind, sum(mJ) AS mJ FROM econ_meter WHERE site = ? AND sol = ? GROUP BY kind').all(site, Number(sol))) kinds[r.kind] = r.mJ;
      for (const [kind, mJ] of Object.entries(unsettled.get(k) ?? {})) kinds[kind] = (kinds[kind] ?? 0) + mJ;
      rows.push({ site, sol: Number(sol), kinds, open: unsettled.has(k) });
    }
    out({ type: 'tables', rows });
    // Physics: a machine that takes recharge after recharge of no more than its idle draw is stranded at its charger.
    const lastSol = marsTime(time).sol - 1;
    const stranded = ro.prepare(`SELECT c.thing_id AS id, count(*) AS n, sum(c.t1 - c.t0) AS ms FROM econ_charges c
      WHERE c.t0 >= ? AND c.t1 <= ? AND c.in_mJ <= 5 * 3600000 GROUP BY c.thing_id HAVING n >= 200 ORDER BY n DESC`)
      .all(solStartOf(lastSol), solStartOf(lastSol + 1));
    out({ type: 'stranded', sol: lastSol, rows: stranded.map((r) => ({ id: r.id, n: r.n, hours: r.ms / 3600000 })) });
  }
  out({ type: 'banks', rows: [...bankStats].map(([k, s]) => {
    const [site, owner, name] = k.split('|');
    return { site, owner, name, count: s.ids.size, full: s.full / s.n, empty: s.empty / s.n, min: s.min, max: s.max };
  }) });
  world.close();
  store.close();
  ro.close();
  process.exit(0);
}

function mulberry(a) {
  return () => {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function iso(t) { return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 19) + 'Z' : String(t); }
