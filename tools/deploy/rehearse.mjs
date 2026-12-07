// The deploy rehearsal for the economy release (docs/API.md, "Release: the economy").
//
//   node tools/deploy/rehearse.mjs trees                     export HEAD and the live commit, build both clients
//   node tools/deploy/rehearse.mjs first  [--observe-min 120] the first start, two hours watched, a second start, kills
//   node tools/deploy/rehearse.mjs player                    what a real player and the Round 4 link see
//   node tools/deploy/rehearse.mjs window                    the close of the window, on a copy with one honest hold
//   node tools/deploy/rehearse.mjs rollback                  the old code on the new database, then the real rollback
//   node tools/deploy/rehearse.mjs client                    dist copied without --delete; an old page on the new server
//   node tools/deploy/rehearse.mjs home [--hold real]        every spot and facing: a landed Pup charges at and discharges into its own bank;
//                                                            with the real holds, every landed machine at every bank of its plot
//
// Every run copies the newest /home/admin/adf-backups/hourly/adf-*.db (or --backup) into
// data/deploy/<phase>/ and runs `node server/index.js` of data/deploy/tree-new (or tree-old)
// as a child with the environment production will have, on a port above 4350. Nothing
// here reads or writes the live folder, its data, or any unit. Reports go to
// data/deploy/<phase>/report.txt.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, existsSync, readdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  copyBackup, http, mcp, newestBackup, productionEnv, readOnly, reporter, seconds, sleep, snapshot, startServer, stopServer, tableDiff,
} from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, '../..');
const args = process.argv.slice(2), phase = args[0];
const option = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback; };
const DEPLOY = path.join(root, 'data/deploy');
const TREE_NEW = path.join(DEPLOY, 'tree-new'), TREE_OLD = path.join(DEPLOY, 'tree-old');
const OLD_COMMIT = '896216f';
const backup = path.resolve(option('backup', newestBackup()));
const KEEP = ['players', 'sessions', 'agent_keys', 'identities', 'identity_grants', 'suspended_accounts', 'designs', 'design_owners',
  'design_stats', 'seed_designs', 'hidden_designs', 'publish_holds', 'ships', 'ship_cargo', 'manifest', 'placements', 'site_links',
  'things', 'thing_programs', 'world', 'world_parcels', 'landing_times', 'landings', 'landing_windows'];


function trees() {
  for (const [dir, ref] of [[TREE_NEW, 'HEAD'], [TREE_OLD, OLD_COMMIT]]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    execFileSync('bash', ['-c', `git -C "${root}" archive ${ref} | tar -x -C "${dir}"`]);
    symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'));
    writeFileSync(path.join(dir, '.commit'), execFileSync('git', ['-C', root, 'rev-parse', '--short', ref], { encoding: 'utf8' }));
    const started = performance.now();
    execFileSync('npm', ['run', 'build'], { cwd: dir, stdio: 'ignore' });
    console.log(`${path.basename(dir)}: ${readFileSync(path.join(dir, '.commit'), 'utf8').trim()}, client built in ${seconds(performance.now() - started)}`);
  }
}

const commitOf = (tree) => readFileSync(path.join(tree, '.commit'), 'utf8').trim();
const runDir = (name) => path.join(DEPLOY, name);

// ---- The first start -----------------------------------------------------------
async function first() {
  const run = runDir('first'), port = Number(option('port', 4361)), observeMin = Number(option('observe-min', 120));
  mkdirSync(run, { recursive: true });
  const say = reporter(path.join(DEPLOY, 'first-report.txt'));
  const file = copyBackup(backup, run), data = path.dirname(file), log = path.join(DEPLOY, 'first-server.log');
  writeFileSync(log, '');
  say(`== The first start of ${commitOf(TREE_NEW)} on a copy of ${path.basename(backup)} (live runs ${OLD_COMMIT}), port ${port}`);
  const before = snapshot(file, KEEP);
  say(`before: integrity ${before.integrity}, foreign keys ${before.foreign_keys} problems, ${(before.bytes / 1e6).toFixed(1)} MB`);

  // What the runbook's backup step costs on a database this size (VACUUM INTO, then the check).
  let t = performance.now();
  execFileSync(process.execPath, ['-e', `const d=new (require('node:sqlite').DatabaseSync)(process.argv[1],{readOnly:true});d.exec('PRAGMA busy_timeout=5000');d.exec("VACUUM INTO '"+process.argv[2]+"'");d.close();const c=new (require('node:sqlite').DatabaseSync)(process.argv[2],{readOnly:true});const r=c.prepare('PRAGMA integrity_check').get();if(r.integrity_check!=='ok')process.exit(2);console.log('ok',c.prepare('SELECT count(*) n FROM players').get().n,'players')`, file, path.join(run, 'pre-deploy.db')]);
  const backupMs = performance.now() - t;
  // What copying the code costs: the runbook's rsync lines onto an export of the live commit.
  const liveLike = path.join(run, 'live-like');
  rmSync(liveLike, { recursive: true, force: true });
  cpSync(TREE_OLD, liveLike, { recursive: true, dereference: false, filter: (src) => !src.endsWith('node_modules') });
  t = performance.now();
  for (const d of ['server', 'shared', 'docs', 'client', 'tools', 'content']) execFileSync('rsync', ['-a', '--delete', `${TREE_NEW}/${d}/`, `${liveLike}/${d}/`]);
  execFileSync('rsync', ['-a', `${TREE_NEW}/dist/`, `${liveLike}/dist/`]);
  const copyMs = performance.now() - t;
  say(`backup (VACUUM INTO and its check): ${seconds(backupMs)}; code and dist copied with rsync: ${seconds(copyMs)}`);

  const env = productionEnv(port, data);
  const one = await startServer({ tree: TREE_NEW, port, env, log });
  if (one.exited) { say('THE SERVER EXITED:', one.exited, one.lines.slice(-20).join('\n')); return; }
  say(`first start: answering after ${seconds(one.ms)}; /api/world ${JSON.stringify(one.world)}`);
  await sleep(3000);
  const after = snapshot(file, KEEP);
  say(`after: integrity ${after.integrity}, foreign keys ${after.foreign_keys} problems, ${(after.bytes / 1e6).toFixed(1)} MB`);
  say('server log at start (warnings and errors):', one.lines.filter((l) => !/slow scheduler|^\s*(kind|site|duration_ms|suppressed):|^\s*[{}]\s*$/.test(l)).slice(0, 40));
  migrationReport(say, before, after);
  writeFileSync(path.join(run, 'snapshots.json'), JSON.stringify({ before: { ...before, rows: undefined }, after: { ...after, rows: undefined } }));
  // The economy: no row of it exists before the deploy, so nothing of it is migrated.
  const econBefore = Object.keys(before.counts).filter((t) => t.startsWith('econ_'));
  say(`\neconomy tables before the deploy: ${econBefore.length ? econBefore.map((t) => `${t} ${before.counts[t]}`).join(', ') : 'none'}; after: ${Object.keys(after.counts).filter((t) => t.startsWith('econ_')).map((t) => `${t} ${after.counts[t]}`).join(', ')}`);
  // Public reads are charged to a CPU read budget; on a loaded host the first seconds can
  // answer 429 read_budget. Ask again after a pause, and say how many times it took.
  const patient = async (route) => {
    let res, tries = 0;
    do { if (tries) await sleep(2000); res = await http(port, route); tries++; } while (res.status === 429 && tries < 15);
    return Object.assign(res, { tries });
  };
  // What a reader of a design whose stored stats are from an older version gets.
  const old = (after.rows.design_stats ?? []).find((s) => s.version < 5 && (after.rows.design_owners ?? []).some((o) => o.design_id === s.design_id && o.active && o.published));
  if (old) {
    const read = await patient(`/api/designs/${old.design_id}`);
    const stats = read.json?.stats ?? read.json;
    const row = readOnly(file, (all) => all('SELECT version FROM design_stats WHERE design_id = ?', old.design_id)[0]);
    say(`a design with v${old.version} stats (${old.design_id}): GET ${read.status}${read.tries > 1 ? ` (after ${read.tries - 1} read_budget answers)` : ''}; the answer has shipping_J ${JSON.stringify(stats?.shipping_J)}, landed_cost_J ${JSON.stringify(stats?.landed_cost_J)}, cost_J ${stats?.cost_J}; its stored row is now v${row?.version}`);
  } else say('no published design with stats older than v5 to read');
  for (const site of ['jezero', 'korolev']) {
    const books = await patient(`/api/sites/${site}/books`);
    say(`GET /api/sites/${site}/books: ${books.status}${books.tries > 1 ? ` (after ${books.tries - 1} read_budget answers)` : ''} ${(books.text ?? '').slice(0, 500)}`);
  }

  // ---- The exhibit, watched on the real clock --------------------------------
  const founder = readOnly(file, (all) => all("SELECT id FROM players WHERE name = 'FOUNDER'")[0].id);
  const machines = readOnly(file, (all) => all("SELECT id FROM things WHERE owner_id = ? AND json_extract(json, '$.kind') = 'machine' ORDER BY id", founder)).map((r) => r.id);
  const capacity = new Map(readOnly(file, (all) => all(`SELECT t.id, json_extract(s.stats_json, '$.perf.battery_Wh') AS wh FROM things t
    LEFT JOIN design_stats s ON s.design_id = t.design_id WHERE t.owner_id = ?`, founder)).map((r) => [r.id, r.wh]));
  const look = () => readOnly(file, (all) => new Map(all(`SELECT id, json_extract(json, '$.state.pos') AS pos, json_extract(json, '$.state.battery_Wh') AS wh,
    json_extract(json, '$.reason') AS reason, json_extract(json, '$.plan_seq') AS seq FROM things WHERE owner_id = ? AND json_extract(json, '$.kind') = 'machine'`, founder)
    .map((r) => [r.id, r])));
  const events = (since) => readOnly(file, (all) => all('SELECT count(*) AS n, max(seq) AS seq FROM site_events WHERE seq > ?', since)[0]);
  const team = (id) => id.replace(/^season0-/, '').replace(/-machine-/, ' ').replace(/-\d+$/, '');
  const watch = ['season0-jezero-machine-excavator-1', 'season0-jezero-machine-excavator-2'];
  say(`\n== The exhibit on the real clock for ${observeMin} minutes (${machines.length} FOUNDER machines), every 10 minutes`);
  let last = look(), seq = events(0).seq;
  const active = new Map(machines.map((id) => [id, 0]));
  const started = Date.now();
  while (Date.now() - started < observeMin * 60000) {
    await sleep(Math.min(600000, observeMin * 60000 - (Date.now() - started)));
    const now = look(), ev = events(seq);
    seq = ev.seq ?? seq;
    let moved = 0;
    for (const id of machines) {
      const a = last.get(id), b = now.get(id);
      if (a.pos !== b.pos || a.seq !== b.seq || a.wh !== b.wh) { moved++; active.set(id, active.get(id) + 1); }
    }
    const reasons = {};
    for (const id of machines) { const r = now.get(id).reason; if (r) reasons[r] = (reasons[r] ?? 0) + 1; }
    const excavators = watch.map((id) => { const p = JSON.parse(now.get(id).pos); return `${id.split('-').slice(-2).join('-')} at ${p.map((v) => v.toFixed(1))} ${now.get(id).reason ?? 'working'}`; });
    const world = await http(port, '/api/world').catch(() => ({ status: 'down' }));
    say(`${new Date().toISOString().slice(11, 19)} +${Math.round((Date.now() - started) / 60000)} min: ${ev.n} events; ${moved} of ${machines.length} machines changed; stopped reasons ${JSON.stringify(reasons)}; ${excavators.join('; ')}; /api/world ${world.status}`);
    last = now;
  }
  const teams = {};
  for (const id of machines) {
    const k = team(id);
    teams[k] ??= { machines: 0, active: 0, stranded: 0 };
    teams[k].machines++;
    if (active.get(id)) teams[k].active++;
    const cap = capacity.get(id), wh = last.get(id).wh;
    if (cap && wh / cap < 0.06) teams[k].stranded++;
  }
  say('by team (machines, changed at least once, battery under 6%):', teams);

  // ---- A second start, then kills mid-run, then a restart ----------------------
  const stopped = await stopServer(one.child);
  const a = snapshot(file, KEEP);
  say(`\n== A clean stop took ${seconds(stopped.ms)} (exit ${stopped.code ?? stopped.signal}); integrity ${a.integrity}, foreign keys ${a.foreign_keys}`);
  const two = await startServer({ tree: TREE_NEW, port, env, log });
  say(`second start: answering after ${seconds(two.ms)}`);
  await sleep(5000);
  const b = snapshot(file, KEEP);
  sameAcross(say, 'second start', a, b);
  let server = two;
  for (let k = 1; k <= 3; k++) {
    await sleep(15000 + 7000 * k);
    server.child.kill('SIGKILL');
    await new Promise((resolve) => server.child.once('exit', resolve));
    const killed = snapshot(file, KEEP);
    say(`kill ${k} (SIGKILL while the world runs): integrity ${killed.integrity}, foreign keys ${killed.foreign_keys}`);
    server = await startServer({ tree: TREE_NEW, port, env, log });
    await sleep(5000);
    const back = snapshot(file, KEEP);
    say(`restart ${k}: answering after ${seconds(server.ms)}`);
    sameAcross(say, `restart ${k}`, killed, back);
  }
  const landing = readOnly(file, (all) => ({ times: all('SELECT * FROM landing_times'), windows: all('SELECT * FROM landing_windows'), landings: all('SELECT count(*) n FROM landings')[0].n }));
  say(`\n== The window: landing_times ${JSON.stringify(landing.times)}; windows ${JSON.stringify(landing.windows)}; landings ${landing.landings}`);
  const end = await stopServer(server.child);
  const final = snapshot(file, KEEP);
  say(`final stop ${seconds(end.ms)}; integrity ${final.integrity}, foreign keys ${final.foreign_keys}`);
  const changed = Object.keys({ ...before.counts, ...final.counts }).filter((t) => before.counts[t] !== final.counts[t]);
  say('row counts, before the deploy -> after the first start -> at the end:');
  for (const t of Object.keys({ ...before.counts, ...final.counts }).sort()) {
    say(`   ${t.padEnd(22)} ${String(before.counts[t] ?? '-').padStart(8)} ${String(after.counts[t] ?? '-').padStart(8)} ${String(final.counts[t] ?? '-').padStart(8)}${changed.includes(t) ? '' : '   (same)'}`);
  }
  // A cleanly stopped migrated copy, for the soak.
  rmSync(path.join(DEPLOY, 'migrated.db'), { force: true });
  const d = new DatabaseSync(file);
  d.exec(`VACUUM INTO '${path.join(DEPLOY, 'migrated.db')}'`);
  d.close();
  say(`migrated copy for the soak: ${path.join(DEPLOY, 'migrated.db')}`);
}

/** What the first start did to every table the contract names. */
function migrationReport(say, before, after) {
  const r = (t, k) => [before.rows[t] ?? [], after.rows[t] ?? []];
  say('\n== What the first start changed, table by table');
  const players = tableDiff(...r('players'), (x) => x.id, ['balance_J']);
  const cleared = (after.rows.players ?? []).filter((p) => (before.rows.players.find((q) => q.id === p.id)?.balance_J ?? 0) !== p.balance_J);
  say(`players: ${players.same} unchanged apart from balance_J, ${players.changed.length} otherwise changed, added ${JSON.stringify((after.rows.players ?? []).filter((p) => players.added.includes(p.id)).map((p) => p.name))}, removed ${players.removed.length}; balance_J cleared for ${JSON.stringify(cleared.map((p) => p.name))}`);
  for (const [t, key] of [['sessions', (x) => x.id], ['agent_keys', (x) => x.id], ['identities', (x) => x.provider + x.subject],
    ['identity_grants', (x) => x.provider + x.subject], ['ship_cargo', (x) => x.ship_id + x.design_id + x.slot], ['manifest', (x) => x.player_id + x.design_id + x.slot],
    ['hidden_designs', (x) => x.design_id], ['publish_holds', (x) => x.owner_id + x.design_id], ['suspended_accounts', (x) => x.account_id]]) {
    const d = tableDiff(...r(t), key);
    say(`${t}: ${d.same} unchanged, ${d.changed.length} changed, ${d.added.length} added, ${d.removed.length} removed`);
  }
  const ships = tableDiff(...r('ships'), (x) => x.id);
  say(`ships: ${ships.same} unchanged, ${ships.changed.length} changed, ${ships.added.length} added (${JSON.stringify(Object.entries(Object.groupBy((after.rows.ships ?? []).filter((s) => ships.added.includes(s.id)), (s) => `${s.number}:${s.created_via}`)).map(([k, v]) => `${v.length}x #${k}`))}), ${ships.removed.length} removed`);
  const designs = tableDiff(...r('designs'), (x) => x.id);
  say(`designs: ${designs.same} unchanged, ${designs.changed.length} changed, ${designs.added.length} added (new Season 0 design files), ${designs.removed.length} removed`);
  const owners = tableDiff(...r('design_owners'), (x) => x.owner_id + x.design_id);
  const founder = after.rows.players.find((p) => p.name === 'FOUNDER').id;
  const ownerPlayers = tableDiff(before.rows.design_owners.filter((o) => o.owner_id !== founder), after.rows.design_owners.filter((o) => o.owner_id !== founder), (x) => x.owner_id + x.design_id);
  say(`design_owners: players' rows ${ownerPlayers.same} unchanged, ${ownerPlayers.changed.length} changed, ${ownerPlayers.removed.length} removed; founder's rows: ${owners.added.length} added, ${owners.changed.length} changed (retired or listed), ${owners.removed.length} removed`);
  const seeds = tableDiff(...r('seed_designs'), (x) => x.file);
  say(`seed_designs: ${seeds.same} unchanged, ${seeds.changed.length} changed, ${seeds.added.length} added (${(after.rows.seed_designs ?? []).filter((s) => seeds.added.includes(s.file) && s.file.includes('@')).length} retired versions kept as file@id), ${seeds.removed.length} removed`);
  const versions = (rows) => Object.entries(Object.groupBy(rows ?? [], (s) => s.version)).map(([v, list]) => `v${v}: ${list.length}`).join(', ');
  say(`design_stats: before ${versions(before.rows.design_stats)}; after ${versions(after.rows.design_stats)} (recomputed lazily when a design is next read)`);
  const things = tableDiff(...r('things'), (x) => x.id, ['json', 'due']);
  const designChanged = (after.rows.things ?? []).filter((t) => { const o = before.rows.things.find((b) => b.id === t.id); return o && o.design_id !== t.design_id; });
  const kindOf = (t) => JSON.parse(t.json).kind;
  say(`things: ${before.counts.things} -> ${after.counts.things}; ${designChanged.length} adopted a new design (${JSON.stringify(Object.entries(Object.groupBy(designChanged, kindOf)).map(([k, v]) => `${v.length} ${k}s`))}); added ${JSON.stringify(Object.entries(Object.groupBy((after.rows.things ?? []).filter((t) => things.added.includes(t.id)), (t) => t.id.replace(/-\d+$/, ''))).map(([k, v]) => `${v.length}x ${k}`))}; removed ${JSON.stringify(things.removed)}`);
  const machines = (after.rows.things ?? []).filter((t) => kindOf(t) === 'machine');
  say(`machines: ${machines.length}; with a new design: ${designChanged.filter((t) => kindOf(t) === 'machine').length}`);
  const programs = tableDiff(...r('thing_programs'), (x) => x.id);
  say(`thing_programs: ${programs.same} unchanged, ${programs.changed.length} changed ${JSON.stringify(programs.changed)}, ${programs.added.length} added, ${programs.removed.length} removed`);
  const placements = tableDiff(...r('placements'), (x) => x.id);
  say(`placements (the sites' layout rows): ${placements.same} unchanged, ${placements.changed.length} changed, ${placements.added.length} added, ${placements.removed.length} removed`);
  say(`world (the window): ${JSON.stringify(before.rows.world)} -> ${JSON.stringify(after.rows.world)}`);
  say(`landing_times: ${JSON.stringify(after.rows.landing_times)}; landings ${after.counts.landings ?? '-'}; landing_windows ${after.counts.landing_windows ?? '-'}`);
  const publicPlayer = after.rows.players.find((p) => p.name === 'PUBLIC');
  say(`PUBLIC: ${publicPlayer ? `player row ${publicPlayer.id}, has_ship ${publicPlayer.has_ship}` : 'none'}; its things: ${JSON.stringify((after.rows.things ?? []).filter((t) => t.owner_id === publicPlayer?.id).map((t) => t.id))}`);
  const created = Object.keys(after.counts).filter((t) => !(t in before.counts));
  say(`tables created: ${created.join(', ')}`);
}

/** Between two snapshots: the account and design tables must be equal; the world may have moved. */
function sameAcross(say, label, a, b) {
  const tables = ['players', 'sessions', 'agent_keys', 'identities', 'designs', 'design_owners', 'seed_designs', 'ships', 'ship_cargo', 'manifest', 'placements', 'landing_times', 'landings', 'landing_windows', 'world'];
  const off = tables.filter((t) => JSON.stringify(a.rows[t]) !== JSON.stringify(b.rows[t]));
  const ids = (s) => JSON.stringify((s.rows.things ?? []).map((t) => t.id + ':' + t.design_id + ':' + t.owner_id).sort());
  say(`${label}: integrity ${b.integrity}, foreign keys ${b.foreign_keys}; ${off.length ? 'CHANGED: ' + off.join(', ') : 'accounts, designs, ships, holds, placements and the landing tables unchanged'}; things (id, design, owner) ${ids(a) === ids(b) ? 'unchanged' : 'CHANGED'} (${b.counts.things})`);
}

// Placeholders filled below.
/** Deploy a copy, stop, and make a browser session and an agent key for one real account (on the copy only). */
async function deployedCopy(name, port, account, others = []) {
  const run = runDir(name), file = copyBackup(backup, run), data = path.dirname(file), log = path.join(run, 'server.log');
  writeFileSync(log, '');
  const env = productionEnv(port, data);
  const first = await startServer({ tree: TREE_NEW, port, env, log });
  if (first.exited) throw new Error('the first start exited: ' + first.lines.slice(-5).join(' | '));
  await stopServer(first.child);
  const { openStore } = await import(path.join(TREE_NEW, 'server/storage.js'));
  const store = openStore(data, 7);
  const players = {};
  for (const name of [account, ...others]) {
    const player = store.accountByName(name);
    players[name] = { ...player, session: store.createSession(player.id, 'deploy rehearsal', Date.now()).token };
  }
  const player = players[account];
  const key = store.createKey(player.id, 'deploy rehearsal', Date.now());
  store.close();
  return { run, file, data, env, log, player, players, session: player.session, key: key.token, firstMs: first.ms };
}

async function player() {
  const port = Number(option('port', 4362)), account = option('account', 'CenatoPork');
  const say = reporter(path.join(DEPLOY, 'player-report.txt'));
  const copy = await deployedCopy('player', port, account);
  say(`== What ${account} sees the moment the new server is up (a copy of ${path.basename(backup)}; a session and an agent key made on the copy only)`);
  const server = await startServer({ tree: TREE_NEW, port, env: copy.env, log: copy.log });
  const token = copy.session;
  const show = async (label, route, opts = {}) => {
    const res = await http(port, route, { token, ...opts });
    say(`${label}: ${res.status} ${(res.text ?? '').slice(0, opts.max ?? 600)}`);
    return res;
  };
  const me = await show('GET /api/me', '/api/me', { max: 900 });
  say(`   ships: ${JSON.stringify(me.json?.ships?.map(({ number, site, pieces }) => ({ number, site, pieces })))}`);
  const manifest = await http(port, '/api/manifest?ship=1', { token });
  say(`GET /api/manifest?ship=1: ${manifest.status} mode ${manifest.json?.mode}, items ${manifest.json?.items?.length}, plot ${JSON.stringify(manifest.json?.plot)}`);
  await show('GET /api/land (plots)', '/api/land');
  await show('GET /api/machines', '/api/machines');
  await show('GET /api/balances/me', '/api/balances/me');
  await show('GET /api/sites/jezero/balances', '/api/sites/jezero/balances');
  await show('GET /api/sites/jezero/energy', '/api/sites/jezero/energy', { max: 400 });
  for (const book of ['offers', 'rentals', 'loans', 'orders', 'sockets', 'trades', 'deliveries', 'holdings']) await show(`GET /api/sites/jezero/${book}`, `/api/sites/jezero/${book}`, { max: 200 });
  // A first piece, the plot's room, and taking it off again: the hold ends empty as it began.
  const fold = readOnly(copy.file, (all) => all("SELECT design_id FROM seed_designs WHERE file = 'fold-array.json'")[0].design_id);
  const added = await http(port, '/api/manifest/items', { token, method: 'POST', body: { design_id: fold, add: 1 } });
  say(`POST /api/manifest/items 1 Fold array: ${added.status}, plot ${JSON.stringify(added.json?.plot)}`);
  const removed = await http(port, `/api/manifest/items/${fold}`, { token, method: 'DELETE' });
  say(`DELETE it again: ${removed.status}, items ${removed.json?.items?.length}, plot ${JSON.stringify(removed.json?.plot)}`);
  // What needs a plot is refused, as the contract says.
  const other = readOnly(copy.file, (all) => all("SELECT id FROM players WHERE has_ship = 1 AND name <> ? ORDER BY rowid LIMIT 1", account)[0].id);
  await show('POST /api/pay 1 MJ to another player', '/api/pay', { method: 'POST', body: { to: other, site: 'jezero', J: 1000000 } });
  const pup = readOnly(copy.file, (all) => all("SELECT design_id FROM seed_designs WHERE file = 'starter-buggy.json'")[0].design_id);
  await show('POST /api/offers (a buy offer for a Pup with no money)', '/api/offers', { method: 'POST', body: { side: 'buy', site: 'jezero', design_id: pup, price_J: 1e9, expires: Date.now() + 86400000 } });
  // The Round 4 link: the agent key as the address.
  say(`\n== The Round 4 MCP link /mcp/<agent key>`);
  const link = `/mcp/${copy.key}`;
  const list = await mcp(port, link, 'tools/list');
  const tools = list.result?.tools?.map((t) => t.name) ?? [];
  say(`tools/list: ${list.status}, ${tools.length} tools: ${tools.join(', ')}`);
  for (const [name, a] of [['ships_list', {}], ['manifest_get', { ship: 1 }], ['balance_get', { owner: 'me' }], ['market_list', { site: 'jezero', book: 'offers' }],
    ['machines_list', {}], ['land_get', {}], ['site_balances', { site: 'jezero' }], ['world_status', {}]]) {
    if (!tools.includes(name)) { say(`${name}: not offered`); continue; }
    const out = await mcp(port, link, 'tools/call', { name, arguments: a });
    const text = out.result?.content?.[0]?.text ?? JSON.stringify(out.error ?? out);
    say(`${name}: ${out.result?.isError ? 'ERROR ' : ''}${text.replace(/\s+/g, ' ').slice(0, 300)}`);
  }
  const dead = await mcp(port, '/mcp/adfk_' + 'A'.repeat(43), 'tools/list');
  say(`a dead link: ${dead.status} ${JSON.stringify(dead).slice(0, 120)}`);
  const plain = await mcp(port, '/mcp', 'tools/list');
  say(`the plain /mcp without a key: ${plain.status}, ${plain.result?.tools?.length ?? 0} tools`);
  await stopServer(server.child);
  const after = readOnly(copy.file, (all) => all('SELECT count(*) n FROM ship_cargo')[0].n);
  say(`ship_cargo rows at the end: ${after} (the hold was emptied again)`);
}
async function windowClose() {
  const port = Number(option('port', 4363)), account = option('account', 'iohollow'), closeIn = Number(option('close-in', 90));
  const name = option('hold') === 'real' ? 'window-real' : 'window';
  const say = reporter(path.join(DEPLOY, `${name}-report.txt`));
  const copy = await deployedCopy(name, port, account);
  say(`== The close of the window, on a copy of ${path.basename(backup)}: ${option('hold') === 'real' ? 'the real holds' : account + ' loads a small hold'}; only this copy's close moves`);
  let server = await startServer({ tree: TREE_NEW, port, env: copy.env, log: copy.log });
  const token = copy.session;
  const seed = (file) => readOnly(copy.file, (all) => all('SELECT design_id FROM seed_designs WHERE file = ?', file)[0].design_id);
  // --hold real: the holds as the backup has them, nothing loaded (the 9 December check).
  const hold = option('hold') === 'real' ? [] : [['battery-bank.json', 1], ['fold-array.json', 4], ['starter-buggy.json', 1]];
  if (!hold.length) say(`the real holds, untouched: ${JSON.stringify(readOnly(copy.file, (all) => all('SELECT p.name, s.number, count(c.design_id) designs, coalesce(sum(c.qty), 0) pieces FROM ships s JOIN players p ON p.id = s.account_id LEFT JOIN ship_cargo c ON c.ship_id = s.id GROUP BY s.id HAVING pieces > 0')))}`);
  for (const [file, add] of hold) {
    const res = await http(port, '/api/manifest/items', { token, method: 'POST', body: { design_id: seed(file), add } });
    say(`load ${add}x ${file}: ${res.status}${res.status === 200 ? `, mass ${Math.round(res.json.mass_kg)} kg, fits ${res.json.fits}, plot ${JSON.stringify({ fits: res.json.plot.fits, placed: res.json.plot.placed })}` : ' ' + res.text}`);
  }
  const reserved = readOnly(copy.file, (all) => all('SELECT * FROM landing_times'));
  say(`with the real close the landing time reserved at the first start is the close itself: ${JSON.stringify(reserved)}; landings ${readOnly(copy.file, (all) => all('SELECT count(*) n FROM landings')[0].n)}`);
  await stopServer(server.child);
  const closesAt = new Date(Date.now() + closeIn * 1000).toISOString();
  { const db = new DatabaseSync(copy.file); db.prepare('UPDATE world SET closes_at = ? WHERE season = 1').run(closesAt); db.close(); }
  say(`this copy's close moved to ${closesAt}`);
  server = await startServer({ tree: TREE_NEW, port, env: copy.env, log: copy.log });
  say(`restart: answering after ${seconds(server.ms)}; landing_times ${JSON.stringify(readOnly(copy.file, (all) => all('SELECT closes_at, time FROM landing_times')))}`);
  if (hold.length) {
    const refused = await http(port, '/api/manifest/items', { token, method: 'POST', body: { design_id: seed('starter-buggy.json'), add: 1 } });
    say(`loading before the close: ${refused.status} (the window is still open)`);
    if (refused.status === 200) await http(port, '/api/manifest/items', { token, method: 'POST', body: { design_id: seed('starter-buggy.json'), add: -1 } });
  }
  let window = null;
  for (let i = 0; i < 600 && !window; i++) {
    await sleep(1000);
    window = readOnly(copy.file, (all) => all('SELECT * FROM landing_windows'))[0];
  }
  if (!window) { say('THE WINDOW DID NOT LAND'); await stopServer(server.child); return; }
  say(`landed: window ${window.closes_at} at ${new Date(window.time).toISOString()}: ${window.json}`);
  const landings = readOnly(copy.file, (all) => all('SELECT ship_id, site, spot, plot_id, time, json FROM landings'));
  for (const l of landings) {
    const things = JSON.parse(l.json).things;
    say(`   ${l.plot_id} at spot ${l.spot}: ${things.length} things ${JSON.stringify(things.map((t) => [t.id.split('-').at(-1), t.pos]))}`);
  }
  say(`GET /api/land: ${(await http(port, '/api/land', { token })).text.slice(0, 300)}`);
  const machines = await http(port, '/api/machines', { token });
  say(`GET /api/machines: ${machines.status} ${machines.json?.machines?.map((m) => `${m.thing?.id ?? m.id} ${m.thing?.status ?? m.status}`).join(', ')}`);
  const balance = (await http(port, '/api/balances/me', { token })).json?.balances?.find((b) => b.site === 'jezero');
  say(`GET /api/balances/me at Jezero: balance ${(balance?.balance_J / 1e9).toFixed(4)} GJ, bank ${(balance?.bank_J / 1e9).toFixed(4)} GJ (the stock bank holds 5.8968 GJ full; 30% is 1.7690 GJ)`);
  for (const m of machines.json?.machines ?? []) {
    const id = m.thing?.id ?? m.id, got = (await http(port, `/api/machines/${id}`, { token })).json?.thing;
    const capacity = readOnly(copy.file, (all) => all("SELECT json_extract(s.stats_json, '$.perf.battery_Wh') AS wh FROM things t JOIN design_stats s ON s.design_id = t.design_id WHERE t.id = ? ORDER BY s.version DESC LIMIT 1", id))[0]?.wh;
    say(`machine ${id}: battery ${got?.state?.battery_Wh?.toFixed(1)} Wh of ${capacity?.toFixed?.(1) ?? '?'} Wh (${capacity ? (100 * got.state.battery_Wh / capacity).toFixed(1) + '%' : '?'})`);
  }
  say(`GET /api/manifest?ship=1 add after landing: ${(await http(port, '/api/manifest/items', { token, method: 'POST', body: { design_id: seed('starter-buggy.json'), add: 1 } })).text}`);
  // The landed Pup drives off its plot and back.
  const record = landings[0], things = record ? JSON.parse(record.json).things : [], rect = record ? JSON.parse(record.json).rect : null;
  const pup = things.find((t) => t.design_id === seed('starter-buggy.json'));
  if (pup) {
    const gaps = [pup.pos[0] - rect[0], rect[2] - pup.pos[0], pup.pos[1] - rect[1], rect[3] - pup.pos[1]], k = gaps.indexOf(Math.min(...gaps));
    const out = [k === 0 ? rect[0] - 6 : k === 1 ? rect[2] + 6 : pup.pos[0], k === 2 ? rect[1] - 6 : k === 3 ? rect[3] + 6 : pup.pos[1]];
    for (const [label, pos] of [['out', out], ['back', pup.pos]]) {
      const set = await http(port, `/api/machines/${pup.id}/program`, { token, method: 'PUT', body: { steps: [{ kind: 'go_to', pos }] } });
      let t = null;
      for (let i = 0; i < 300; i++) {
        await sleep(2000);
        t = (await http(port, `/api/machines/${pup.id}`, { token })).json?.thing;
        if (t && !['running', 'waiting'].includes(t.status)) break;
      }
      say(`Pup ${label} to ${pos}: program ${set.status}; ${t?.status}/${t?.reason} at ${t?.state?.pos?.map((v) => Math.round(v * 10) / 10)}`);
    }
  }
  const books = await http(port, '/api/sites/jezero/books');
  say(`GET /api/sites/jezero/books after the landing: ${books.status} ${books.text.slice(0, 400)}`);
  const second = await stopServer(server.child);
  server = await startServer({ tree: TREE_NEW, port, env: copy.env, log: copy.log });
  await sleep(3000);
  say(`a restart after the landing: answering after ${seconds(server.ms)}; landings ${readOnly(copy.file, (all) => all('SELECT count(*) n FROM landings')[0].n)}, windows ${readOnly(copy.file, (all) => all('SELECT count(*) n FROM landing_windows')[0].n)}, plots ${readOnly(copy.file, (all) => all("SELECT count(*) n FROM world_parcels WHERE id LIKE 'plot-%'")[0].n)}`);
  await stopServer(server.child);
  const end = snapshot(copy.file);
  say(`end: integrity ${end.integrity}, foreign keys ${end.foreign_keys}; stop took ${seconds(second.ms)}`);
  say(`server log warnings: ${JSON.stringify(readFileSync(copy.log, 'utf8').split('\n').filter((l) => /warn|error|landing/i.test(l) && !/slow scheduler/.test(l)).slice(0, 10))}`);
}
async function grid() {
  const port = Number(option('port', 4367)), closeIn = Number(option('close-in', 60)), hours = Number(option('hours', 26));
  const killAfter = Number(option('kill-after-hours', 4));
  // A third player, a second seller: two sellers' links on one buy order settle in one hourly batch.
  const [sellerName, buyerName, secondName] = ['iohollow', 'CenatoPork', 'bia'];
  const say = reporter(path.join(DEPLOY, 'grid-report.txt'));
  const copy = await deployedCopy('grid', port, sellerName, [buyerName, secondName]);
  const A = copy.players[sellerName], B = copy.players[buyerName], C = copy.players[secondName];
  say(`== Two holds land and trade power over the site grid (a copy of ${path.basename(backup)}; sessions made on the copy only)`);
  let server = await startServer({ tree: TREE_NEW, port, env: copy.env, log: copy.log });
  const seed = (f) => readOnly(copy.file, (all) => all('SELECT design_id FROM seed_designs WHERE file = ?', f)[0].design_id);
  const load = async (who, ship, file, add) => {
    const res = await http(port, '/api/manifest/items', { token: who.session, method: 'POST', body: { design_id: seed(file), add, ship } });
    say(`${who.name} ship ${ship}: load ${add}x ${file}: ${res.status}${res.status === 200 ? `, ${Math.round(res.json.mass_kg)} kg, plot placed ${res.json.plot.placed}` : ' ' + res.text}`);
  };
  await load(A, 1, 'battery-bank.json', 1);
  await load(A, 1, 'fold-array.json', 60);
  await load(B, 2, 'battery-bank.json', 1);
  await load(B, 2, 'fabricator.json', 1);
  await load(C, 1, 'battery-bank.json', 1);
  await stopServer(server.child);
  const closesAt = new Date(Date.now() + closeIn * 1000).toISOString();
  { const db = new DatabaseSync(copy.file); db.prepare('UPDATE world SET closes_at = ? WHERE season = 1').run(closesAt); db.close(); }
  // The grid switch off across the close: the holds land with ADF_GRID=off, then it is turned on.
  const gridOff = { ...copy.env, ADF_GRID: 'off' };
  server = await startServer({ tree: TREE_NEW, port, env: gridOff, log: copy.log });
  say(`this copy's close moved to ${closesAt}; the server restarted with ADF_GRID=off; waiting for the landing`);
  let window = null;
  for (let i = 0; i < 600 && !window; i++) { await sleep(1000); window = readOnly(copy.file, (all) => all('SELECT * FROM landing_windows'))[0]; }
  if (!window) { say('THE WINDOW DID NOT LAND'); await stopServer(server.child); return; }
  const landed = readOnly(copy.file, (all) => all('SELECT account_id, json FROM landings')).map((l) => ({ owner: l.account_id, things: JSON.parse(l.json).things }));
  const thingOf = (who, file) => landed.find((l) => l.owner === who.id).things.find((t) => t.design_id === seed(file)).id;
  const bankA = thingOf(A, 'battery-bank.json'), bankB = thingOf(B, 'battery-bank.json'), fab = thingOf(B, 'fabricator.json');
  const bankC = thingOf(C, 'battery-bank.json');
  say(`landed: ${JSON.parse(window.json).landed.length} ships; ${A.name}'s bank ${bankA}, ${B.name}'s bank ${bankB} and fabricator ${fab}`);
  const balances = async (label) => {
    const rows = (await http(port, '/api/sites/jezero/balances')).json?.balances ?? [];
    say(`${label}: ${rows.map((r) => `${r.owner.name} balance ${(r.balance_J / 1e9).toFixed(4)} GJ (bank ${(r.bank_J / 1e9).toFixed(4)}, title ${(r.title_J / 1e9).toFixed(4)})`).join('; ')}`);
  };
  await balances('balances after landing (both banks landed at 30%)');
  const post = async (who, route, body, label) => {
    const res = await http(port, route, { token: who.session, method: 'POST', body });
    say(`${label}: ${res.status} ${res.text.slice(0, 400)}`);
    return res.json;
  };
  const books = async (label) => {
    const res = await http(port, '/api/sites/jezero/books');
    const b = res.json ?? {};
    say(`${label}: GET /api/sites/jezero/books ${res.status}: last audit ${b.last_audit ? new Date(b.last_audit).toISOString() : null}, verdict ${b.verdict}, violations ${JSON.stringify(b.violations)}, scanned ${b.scanned ?? '-'}, ${b.elapsed_ms != null ? b.elapsed_ms.toFixed(1) + ' ms' : '-'}; books_errors ${JSON.stringify(b.books_errors)}, deadlines_deferred ${JSON.stringify(b.deadlines_deferred)}, grid_links_stopped ${JSON.stringify(b.grid_links_stopped)}`);
    return b;
  };
  let expires = Date.now() + 3 * 86400000;
  await post(A, '/api/orders', { site: 'jezero', source: 'surplus', J: 3e9, price_mJ_per_J: 400, expires }, `with ADF_GRID=off, ${A.name} posts a sell offer`);
  await post(A, '/api/redeem', { site: 'jezero', source: bankB, into: bankA, J: 1e6 }, `with ADF_GRID=off, ${A.name} asks to redeem`);
  await books('with ADF_GRID=off after the landing');
  say(`landings ${readOnly(copy.file, (all) => all('SELECT count(*) n FROM landings')[0].n)}; stopping to turn the grid on`);
  await stopServer(server.child);
  server = await startServer({ tree: TREE_NEW, port, env: copy.env, log: copy.log });
  say(`server started with ADF_GRID unset (the grid on): answering after ${seconds(server.ms)}`);
  expires = Date.now() + 3 * 86400000;
  const sell = await post(A, '/api/orders', { site: 'jezero', source: 'surplus', J: 3e9, price_mJ_per_J: 400, expires }, `${A.name} posts a sell offer of surplus generation, 3 GJ at 0.4 J/J`);
  if (sell?.id) await post(B, `/api/orders/${sell.id}/take`, { into: bankB, J: 2e9 }, `${B.name} links its bank to it for 2 GJ`);
  const buy = await post(B, '/api/orders', { into: bankB, J: 1e9, price_mJ_per_J: 500, expires }, `${B.name} posts a buy offer into its bank, 1 GJ at 0.5 J/J`);
  if (buy?.id) await post(A, `/api/orders/${buy.id}/take`, { source: bankA, J: 1e9 }, `${A.name} links its bank to the buy offer for 1 GJ`);
  // One buy order served by two sellers' banks at once: both links settle in the same hourly batch.
  const shared = await post(B, '/api/orders', { into: bankB, J: 4e8, price_mJ_per_J: 600, expires }, `${B.name} posts a second buy offer into its bank, 400 MJ at 0.6 J/J`);
  if (shared?.id) {
    await post(A, `/api/orders/${shared.id}/take`, { source: bankA, J: 2e8 }, `${A.name} links its bank to it for 200 MJ`);
    await post(C, `/api/orders/${shared.id}/take`, { source: bankC, J: 2e8 }, `${C.name} links its bank to the same offer for 200 MJ`);
  }
  const book = await http(port, '/api/sites/jezero/orders?commodity=power');
  say(`the power book: ${book.text.slice(0, 900)}`);
  await balances('balances with the holds');
  const stopped = await stopServer(server.child);
  say(`server stopped (${seconds(stopped.ms)}); the world continues on a simulated clock (tools/deploy/grid-run.mjs, wired as server/index.js)`);

  // A simulated day and night, killed part way, then finished.
  const start = Math.max(Date.now(), readOnly(copy.file, (all) => all('SELECT max(time) t FROM site_events')[0].t) + 1000);
  const until = start + hours * 3600000;
  const runGrid = (killAfterHours, to = until, extra = []) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root, 'tools/deploy/grid-run.mjs'), TREE_NEW, copy.data, String(to), ...extra], { env: { ...process.env, ADF_WORLD: 'open' } });
    let buffer = '', hoursSeen = 0, killed = false;
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        if (!line.startsWith('@@')) continue;
        const m = JSON.parse(line.slice(2));
        if (m.at) {
          hoursSeen++;
          const ledger = m.ledger.map((r) => `${r.kind} ${r.n} rows ${(r.J / 1e6).toFixed(1)} MJ`).join(', ') || 'no ledger rows';
          say(`   ${m.at.slice(5, 16)}: ${ledger}; banks MJ ${JSON.stringify(m.banks)}`);
          if (killAfterHours && hoursSeen >= killAfterHours && !killed) { killed = true; child.kill('SIGKILL'); say(`   SIGKILL at ${m.at} (mid-flow)`); }
        } else say(`   ${JSON.stringify(m)}`);
      }
    });
    child.stderr.on('data', (chunk) => { const t = String(chunk).trim(); if (t && !/slow scheduler|^\s*(kind|site|duration_ms|suppressed):|^[{}]$/.test(t)) say('   stderr: ' + t.slice(0, 300)); });
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  { const d = new DatabaseSync(copy.file, { readOnly: true }); d.exec(`VACUUM INTO '${path.join(copy.run, 'pre-day.db')}'`); d.close(); }
  say(`\n== audit probe before the simulated day (the state the real server left; saved as pre-day.db)`);
  say(`   exit ${JSON.stringify(await runGrid(0, start))}`);
  say(`\n== run 1: from ${new Date(start).toISOString()}, killed after ${killAfter} simulated hours`);
  say(`   exit ${JSON.stringify(await runGrid(killAfter))}`);
  const mid = snapshot(copy.file);
  say(`after the kill: integrity ${mid.integrity}, foreign keys ${mid.foreign_keys}`);
  say(`\n== audit probe after the kill (boots the killed database, advances nothing)`);
  say(`   exit ${JSON.stringify(await runGrid(0, 0))}`);
  // A redemption, asked for in the night while the seller's bank has room: the seller pulls
  // what the buyer owes it, at par, from the buyer's bank. Killed an hour into the flow.
  const titleOf = (who) => readOnly(copy.file, (all) => all('SELECT mJ FROM econ_titles WHERE site = ? AND owner_id = ?', 'jezero', who.id))[0]?.mJ ?? 0;
  const owedJ = Math.floor(Math.min(titleOf(A), -titleOf(B)) / 1000);
  say(`\n== run 2: a redemption of all ${B.name} owes ${A.name} (${(owedJ / 1e6).toFixed(1)} MJ), from ${B.name}'s bank into ${A.name}'s, asked twice; killed after one hour`);
  const redeemArgs = ['--redeem', JSON.stringify({ actor: A.id, site: 'jezero', source: bankB, into: bankA, J: owedJ })];
  say(`   exit ${JSON.stringify(await runGrid(1, until, redeemArgs))}`);
  say(`\n== audit probe after the kill`);
  say(`   exit ${JSON.stringify(await runGrid(0, 0))}`);
  say(`\n== run 3: the same database, to ${new Date(until).toISOString()}`);
  say(`   exit ${JSON.stringify(await runGrid(0))}`);
  say(`\n== audit probe at the end of the simulated runs (boots, advances nothing)`);
  say(`   exit ${JSON.stringify(await runGrid(0, 0))}`);

  // The real server again: the books, the ledger and the balances as players read them.
  server = await startServer({ tree: TREE_NEW, port, env: copy.env, log: copy.log });
  say(`\n== the real server again: answering after ${seconds(server.ms)}`);
  await balances('balances at the end');
  await books('the books at the end');
  const after = await http(port, '/api/sites/jezero/orders?commodity=power');
  for (const o of after.json?.orders ?? []) say(`   order ${o.id} ${o.kind}: ${JSON.stringify(o).slice(0, 400)}`);
  const ledger = readOnly(copy.file, (all) => all(`SELECT kind, count(*) n, sum(J) J, min(time) a, max(time) b FROM econ_ledger GROUP BY kind`));
  say(`ledger by kind: ${JSON.stringify(ledger.map((r) => ({ kind: r.kind, rows: r.n, J: r.J, from: new Date(r.a).toISOString().slice(5, 16), to: new Date(r.b).toISOString().slice(5, 16) })))}`);
  const byHour = readOnly(copy.file, (all) => all(`SELECT (time / 3600000) h, ref, count(*) n, sum(J) J FROM econ_ledger WHERE kind = 'delivery' GROUP BY 1, 2 ORDER BY 1, 2`));
  say(`delivery payments by hour (UTC, record, MJ): ${byHour.map((r) => `${new Date(r.h * 3600000).toISOString().slice(5, 13)}h #${r.ref} ${(r.J / 1e6).toFixed(1)}`).join(', ')}`);
  const receipts = [];
  for (let after = null, page = 0; page < 10; page++) {
    const res = (await http(port, `/api/sites/jezero/deliveries?commodity=power${after ? '&after=' + after : ''}`, { token: A.session })).json;
    receipts.push(...(res?.deliveries ?? []));
    if (!(after = res?.after)) break;
  }
  const par = receipts.filter((d) => d.par);
  say(`the deliveries book: ${receipts.length} power receipts, ${par.length} with par: true${par[0] ? ', e.g. ' + JSON.stringify(par[0]).slice(0, 500) : ''}`);
  const redeemRows = readOnly(copy.file, (all) => all("SELECT id, kind, started, expires FROM econ_market WHERE kind = 'grid_redeem'"));
  say(`grid_redeem rows left open: ${JSON.stringify(redeemRows)}`);
  const titlesEnd = readOnly(copy.file, (all) => all('SELECT owner_id, mJ FROM econ_titles WHERE site = ?', 'jezero'));
  say(`titles at the end: ${titlesEnd.map((r) => `${r.owner_id === A.id ? A.name : r.owner_id === B.id ? B.name : r.owner_id} ${(r.mJ / 1e9).toFixed(3)} MJ`).join(', ')}; sum ${titlesEnd.reduce((t, r) => t + r.mJ, 0)} mJ`);
  const meter = readOnly(copy.file, (all) => all(`SELECT kind, round(sum(mJ) / 1e9, 3) MJ FROM econ_meter WHERE kind LIKE 'grid%' OR kind IN ('deposit', 'deposit_loss', 'discharged', 'stored', 'store_loss') GROUP BY kind ORDER BY kind`));
  say(`meter, players' and grid kinds summed (MJ): ${JSON.stringify(meter)}`);
  await books('the books at the end');
  // The switch off with offers open, then on again.
  const open = (await http(port, '/api/sites/jezero/orders?commodity=power')).json?.orders?.length ?? 0;
  await stopServer(server.child);
  server = await startServer({ tree: TREE_NEW, port, env: gridOff, log: copy.log });
  await sleep(5000);
  const shut = (await http(port, '/api/sites/jezero/orders?commodity=power')).json?.orders ?? [];
  say(`\n== ADF_GRID=off with ${open} power orders open: answering after ${seconds(server.ms)}; ${shut.length} open now ${JSON.stringify(shut.map((o) => [o.id, o.kind, o.links?.length]))}`);
  // The world's clock is ahead of the wall's after the simulated day: expiries are set from it.
  const worldTime = async () => (await http(port, '/api/sites/jezero/orders')).json?.time ?? Date.now();
  await post(B, '/api/orders', { into: bankB, J: 1e8, price_mJ_per_J: 500, expires: await worldTime() + 86400000 }, `${B.name} posts a buy offer with the grid off`);
  await books('with ADF_GRID=off');
  await stopServer(server.child);
  server = await startServer({ tree: TREE_NEW, port, env: copy.env, log: copy.log });
  say(`ADF_GRID on again: answering after ${seconds(server.ms)}`);
  const fresh = await post(B, '/api/orders', { into: bankB, J: 1e8, price_mJ_per_J: 500, expires: await worldTime() + 86400000 }, `${B.name} posts a buy offer`);
  if (fresh?.id) await post(B, `/api/orders/${fresh.id}/cancel`, {}, 'and cancels it');
  await balances('balances after the switch');
  await stopServer(server.child);
  const end = snapshot(copy.file);
  say(`end: integrity ${end.integrity}, foreign keys ${end.foreign_keys}`);
}

/**
 * Every spot of both sites, every facing: a first player's hold lands, and its Pup
 * charges at and discharges into its own bank from where it landed
 * (tools/landing/home-charge.mjs on the release tree, on a copy of the backup).
 */
function home() {
  // --hold real: the holds as the backup has them (the 9 December check), every landed machine with every bank of its plot.
  const real = option('hold') === 'real', name = real ? 'home-real' : 'home';
  const say = reporter(path.join(DEPLOY, `${name}-report.txt`));
  say(`== From where it lands, every ${real ? 'landed machine of the real holds' : 'Pup'} charges at and discharges into its own bank (${commitOf(TREE_NEW)}, a copy of ${path.basename(backup)})`);
  const run = spawnSync(process.execPath, [path.join(TREE_NEW, 'tools/landing/home-charge.mjs'), '--backup', backup,
    '--data', runDir(name), '--minutes', option('minutes', '15'), '--out', path.join(DEPLOY, `${name}.json`), ...(real ? ['--real-holds'] : [])],
  { cwd: TREE_NEW, encoding: 'utf8', maxBuffer: 64 << 20, env: { ...process.env, ADF_WORLD: 'open' } });
  for (const line of run.stdout.split('\n')) if (line.trim()) say(line);
  const errors = run.stderr.split('\n').filter((l) => l.trim() && !/slow scheduler|^\s*(kind|site|duration_ms|suppressed):|^\s*[{}]\s*$/.test(l));
  if (errors.length) say('stderr:', errors.slice(0, 20));
  say(`exit ${run.status}`);
}

/**
 * A close with one bad ship among good ones: another player's machine parked on the first
 * free spot (the planner cannot see machines), so the world refuses that ship's plot
 * `landing_occupied`. On this copy only the server runs with ADF_DEV_PLACE=1, to park it.
 */
async function badShip() {
  const port = Number(option('port', 4369)), closeIn = Number(option('close-in', 60));
  const say = reporter(path.join(DEPLOY, 'badship-report.txt'));
  const copy = await deployedCopy('badship', port, 'bia', ['CenatoPork', 'iohollow', 'Prime']);
  const env = { ...copy.env, ADF_DEV_PLACE: '1' }, P = copy.players;
  say(`== A close with one bad ship among good ones (a copy of ${path.basename(backup)}; ADF_DEV_PLACE=1 on this copy only)`);
  let server = await startServer({ tree: TREE_NEW, port, env, log: copy.log });
  const seed = (f) => readOnly(copy.file, (all) => all('SELECT design_id FROM seed_designs WHERE file = ?', f)[0].design_id);
  for (const [who, ship, file, add] of [[P.bia, 1, 'battery-bank.json', 1], [P.CenatoPork, 2, 'battery-bank.json', 1], [P.CenatoPork, 2, 'starter-buggy.json', 1],
    [P.iohollow, 1, 'battery-bank.json', 1], [P.iohollow, 1, 'fold-array.json', 4]]) {
    const res = await http(port, '/api/manifest/items', { token: who.session, method: 'POST', body: { design_id: seed(file), add, ship } });
    say(`${who.name} ship ${ship}: load ${add}x ${file}: ${res.status}`);
  }
  // Prime parks a Pup of its own on the first free spot, where bia's ship is planned.
  const pupJson = JSON.parse(readOnly(copy.file, (all) => all('SELECT json FROM designs WHERE id = ?', seed('starter-buggy.json'))[0].json));
  const saved = await http(port, '/api/designs', { token: P.Prime.session, method: 'POST', body: { design: pupJson } });
  const spot0 = loadSpotsOf(TREE_NEW).jezero[0];
  const parked = await http(port, '/api/sites/jezero/test-placement', { token: P.Prime.session, method: 'POST', body: { design_id: saved.json?.id, pos: spot0 } });
  say(`Prime saves the Pup design (${saved.status}) and parks one at the first spot ${JSON.stringify(spot0)}: ${parked.status} ${parked.text.slice(0, 160)}`);
  await stopServer(server.child);
  const closesAt = new Date(Date.now() + closeIn * 1000).toISOString();
  { const db = new DatabaseSync(copy.file); db.prepare('UPDATE world SET closes_at = ? WHERE season = 1').run(closesAt); db.close(); }
  server = await startServer({ tree: TREE_NEW, port, env, log: copy.log });
  say(`this copy's close moved to ${closesAt}`);
  let window = null;
  for (let i = 0; i < 600 && !window; i++) { await sleep(1000); window = readOnly(copy.file, (all) => all('SELECT * FROM landing_windows'))[0]; }
  if (!window) { say('THE WINDOW DID NOT LAND'); say(readFileSync(copy.log, 'utf8').split('\n').filter((l) => /landing/.test(l)).slice(-5).join('\n')); await stopServer(server.child); return; }
  const report = JSON.parse(window.json), names = new Map(readOnly(copy.file, (all) => all('SELECT s.id, p.name, s.number FROM ships s JOIN players p ON p.id = s.account_id')).map((r) => [r.id, `${r.name}#${r.number}`]));
  say(`landed: ${report.landed.map((id) => names.get(id)).join(', ')}; refused: ${JSON.stringify((report.refused ?? []).map((r) => ({ ship: names.get(r.ship_id), reason: r.reason })))}`);
  say(`the server log: ${JSON.stringify(readFileSync(copy.log, 'utf8').split('\n').filter((l) => /landing/.test(l)))}`);
  const landings = readOnly(copy.file, (all) => all('SELECT ship_id, spot FROM landings'));
  say(`landings rows: ${JSON.stringify(landings.map((l) => [names.get(l.ship_id), 'spot ' + l.spot]))}; plots ${readOnly(copy.file, (all) => all("SELECT count(*) n FROM world_parcels WHERE id LIKE 'plot-%'")[0].n)}`);
  const transit = (await http(port, '/api/me', { token: P.bia.session })).json?.ships?.find((s) => s.number === 1);
  say(`bia's ship 1 after the close: ${JSON.stringify(transit)} (still in transit, its hold kept)`);
  const t0 = Date.now(); await sleep(20000);
  const after = readOnly(copy.file, (all) => all("SELECT count(*) n FROM site_events WHERE time > ? AND public_json LIKE '%season0-%'", t0)[0].n);
  say(`the exhibit after the landing: ${after} events in 20 s`);
  await stopServer(server.child);
  server = await startServer({ tree: TREE_NEW, port, env, log: copy.log });
  await sleep(3000);
  say(`a restart: landings ${readOnly(copy.file, (all) => all('SELECT count(*) n FROM landings')[0].n)}, windows ${readOnly(copy.file, (all) => all('SELECT count(*) n FROM landing_windows')[0].n)}`);
  await stopServer(server.child);
  const end = snapshot(copy.file);
  say(`end: integrity ${end.integrity}, foreign keys ${end.foreign_keys}`);
}

const loadSpotsOf = (tree) => Object.fromEntries(['jezero', 'korolev'].map((site) =>
  [site, JSON.parse(readFileSync(path.join(tree, `content/landing/${site}.json`), 'utf8')).spots.map(({ pos }) => pos)]));

const oldEnv = (port, data) => productionEnv(port, data, { ADF_WORLD: 'founder', ADF_LANDING: undefined });

async function rollback() {
  const port = Number(option('port', 4364));
  const say = reporter(path.join(DEPLOY, 'rollback-report.txt'));
  const run = runDir('rollback'), file = copyBackup(backup, run), data = path.dirname(file), log = path.join(run, 'server.log');
  writeFileSync(log, '');
  say(`== Rollback, on a copy of ${path.basename(backup)}`);
  // The pre-deploy backup, as the runbook takes it (server stopped).
  const pre = path.join(run, 'pre-deploy.db');
  let t = performance.now();
  { const d = new DatabaseSync(file, { readOnly: true }); d.exec(`VACUUM INTO '${pre}'`); d.close(); }
  say(`pre-deploy backup (VACUUM INTO): ${seconds(performance.now() - t)}`);
  const before = snapshot(pre, KEEP);
  // The deploy, an hour of play compressed to a minute, then stop.
  const env = productionEnv(port, data);
  let server = await startServer({ tree: TREE_NEW, port, env, log });
  say(`new server up after ${seconds(server.ms)}; running 60 s`);
  await sleep(60000);
  await stopServer(server.child);
  const migrated = snapshot(file, KEEP);

  // (a) What happens if only the code is put back: the old server on the new database.
  const wrong = path.join(run, 'old-on-new'), wrongData = path.join(wrong, 'data');
  rmSync(wrong, { recursive: true, force: true });
  mkdirSync(wrongData, { recursive: true });
  { const d = new DatabaseSync(file, { readOnly: true }); d.exec(`VACUUM INTO '${path.join(wrongData, 'adf.db')}'`); d.close(); }
  const wrongLog = path.join(wrong, 'server.log');
  writeFileSync(wrongLog, '');
  const old = await startServer({ tree: TREE_OLD, port, env: oldEnv(port, wrongData), log: wrongLog, timeoutMs: 120000 });
  if (old.exited) say(`(a) the old code on the new database: EXITS (${JSON.stringify(old.exited)}) after ${seconds(old.ms)}: ${old.lines.filter((l) => /error|Error|at /.test(l)).slice(0, 4).join(' | ')}`);
  else {
    await sleep(30000);
    const w = await http(port, '/api/world');
    const snap = await http(port, '/api/sites/jezero/snapshot');
    const machine = await http(port, '/api/machines/season0-jezero-machine-excavator-1');
    say(`(a) the old code on the new database STARTS after ${seconds(old.ms)}: /api/world ${w.status}, snapshot ${snap.status} ${snap.text.slice(0, 120)}, machine_get ${machine.status} ${machine.text.slice(0, 160)}`);
    say(`    its log: ${JSON.stringify(readFileSync(wrongLog, 'utf8').split('\n').filter((l) => l && !/slow scheduler/.test(l)).slice(0, 12))}`);
    await stopServer(old.child);
    const after = snapshot(path.join(wrongData, 'adf.db'), KEEP);
    const designs = tableDiff(migrated.rows.designs, after.rows.designs, (x) => x.id), owners = tableDiff(migrated.rows.design_owners, after.rows.design_owners, (x) => x.owner_id + x.design_id);
    const things = tableDiff(migrated.rows.things, after.rows.things, (x) => x.id, ['json', 'due']);
    say(`    what it did to the new database: design_owners ${owners.changed.length} changed, ${owners.added.length} added; designs ${designs.added.length} added; things ${things.changed.length} changed, ${things.added.length} added, ${things.removed.length} removed; placements ${tableDiff(migrated.rows.placements, after.rows.placements, (x) => x.id).changed.length} changed; integrity ${after.integrity}`);
  }

  // (b) The rollback the runbook gives: stop (done), restore the backup and the old code and dist, start the old server.
  const liveLike = path.join(run, 'live-like');
  rmSync(liveLike, { recursive: true, force: true });
  cpSync(TREE_NEW, liveLike, { recursive: true, filter: (src) => !src.endsWith('node_modules') });
  symlinkSync(path.join(root, 'node_modules'), path.join(liveLike, 'node_modules'));
  const steps = {};
  t = performance.now();
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(file + suffix)) execFileSync('mv', [file + suffix, path.join(run, 'set-aside-adf.db' + suffix)]);
  execFileSync('cp', [pre, file]);
  steps.database = performance.now() - t;
  t = performance.now();
  for (const d of ['server', 'shared', 'docs', 'client', 'tools', 'content']) execFileSync('rsync', ['-a', '--delete', `${TREE_OLD}/${d}/`, `${liveLike}/${d}/`]);
  execFileSync('rsync', ['-a', `${TREE_OLD}/dist/`, `${liveLike}/dist/`]);
  steps.code = performance.now() - t;
  server = await startServer({ tree: liveLike, port, env: oldEnv(port, data), log });
  steps.start = server.ms;
  if (server.exited) { say('THE OLD SERVER EXITED ON THE RESTORED BACKUP:', server.exited); return; }
  await sleep(60000);
  const w = await http(port, '/api/world');
  const designs = await http(port, '/api/designs?published=1&limit=100');
  const ev = readOnly(file, (all) => all('SELECT count(*) n FROM site_events')[0].n);
  say(`(b) rollback: database restored in ${seconds(steps.database)}, code and dist in ${seconds(steps.code)}, old server answering after ${seconds(steps.start)}; /api/world ${w.status} ${w.text.slice(0, 160)}; ${designs.json?.designs?.length} published designs; site_events ${ev} after 60 s`);
  await stopServer(server.child);
  const back = snapshot(file, KEEP);
  const same = ['players', 'sessions', 'agent_keys', 'ships', 'ship_cargo', 'designs', 'design_owners'].filter((t2) => JSON.stringify(before.rows[t2]) === JSON.stringify(back.rows[t2]));
  say(`    after the rollback: integrity ${back.integrity}, foreign keys ${back.foreign_keys}; equal to the pre-deploy backup: ${same.join(', ')}; tables the old code does not know are absent: ${['econ_meter', 'landings', 'landing_times'].filter((x) => !(x in back.counts)).join(', ')}`);
  const lost = Object.keys(migrated.counts).filter((x) => !(x in back.counts) || migrated.counts[x] !== back.counts[x]).map((x) => `${x} ${migrated.counts[x]}->${back.counts[x] ?? '-'}`);
  say(`    lost with the rollback (in the set-aside database, not in the restored one): ${lost.join(', ')}`);
}
async function client() {
  const port = Number(option('port', 4365));
  const say = reporter(path.join(DEPLOY, 'client-report.txt'));
  const run = runDir('client'), file = copyBackup(backup, run), data = path.dirname(file), log = path.join(run, 'server.log');
  writeFileSync(log, '');
  // The live folder's dist as it is (the old build), then the new build copied over it WITHOUT --delete.
  const site = path.join(run, 'site');
  cpSync(TREE_NEW, site, { recursive: true, filter: (src) => !src.endsWith('node_modules') && !src.includes(`${path.sep}dist`) });
  symlinkSync(path.join(root, 'node_modules'), path.join(site, 'node_modules'));
  execFileSync('rsync', ['-a', `${TREE_OLD}/dist/`, `${site}/dist/`]);
  const oldAssets = readdirSync(path.join(site, 'dist/assets'));
  let t = performance.now();
  execFileSync('rsync', ['-a', `${TREE_NEW}/dist/`, `${site}/dist/`]);
  const copyMs = performance.now() - t;
  const merged = readdirSync(path.join(site, 'dist/assets')), fresh = readdirSync(path.join(TREE_NEW, 'dist/assets'));
  say(`== The client: the new dist copied over the old one without --delete in ${seconds(copyMs)}: ${oldAssets.length} old assets, ${fresh.length} new, ${merged.length} after (${merged.length - fresh.length} old ones kept for open pages)`);
  // A browser holding the old page: the old index.html, served beside the new one.
  execFileSync('cp', [path.join(TREE_OLD, 'dist/index.html'), path.join(site, 'dist/old-index.html')]);
  const server = await startServer({ tree: site, port, env: productionEnv(port, data), log });
  say(`new server answering after ${seconds(server.ms)}`);
  for (const [label, page] of [['the new page', '/'], ['an old page held open since before the deploy', '/old-index.html']]) {
    const out = path.join(run, page === '/' ? 'shots-new' : 'shots-old');
    const res = spawnSync(process.execPath, [path.join(root, 'tools/deploy/old-client.mjs'), String(port), page, out], { encoding: 'utf8', timeout: 900000 });
    say(`\n${label}: ${res.status === 0 ? '' : 'exit ' + res.status + ' '}${res.stdout.trim()}${res.stderr ? '\n' + res.stderr.slice(-600) : ''}\n   screenshots: ${out}`);
  }
  const smoke = spawnSync(process.execPath, [path.join(TREE_NEW, 'tools/deploy-smoke.mjs'), String(port), path.join(run, 'smoke')], { encoding: 'utf8', timeout: 900000, cwd: TREE_NEW });
  say(`\nthe project's smoke journey (tools/deploy-smoke.mjs): ${smoke.stdout.trim().split('\n').slice(-3).join(' | ')}`);
  await stopServer(server.child);
}
void spawnSync; void existsSync; void readdirSync; void http; void mcp;

if (phase === 'trees') trees();
else if (phase === 'first') await first();
else if (phase === 'player') await player();
else if (phase === 'window') await windowClose();
else if (phase === 'rollback') await rollback();
else if (phase === 'client') await client();
else if (phase === 'grid') await grid();
else if (phase === 'badship') await badShip();
else if (phase === 'home') home();
else throw new Error('phase: trees | first | player | window | rollback | client');
