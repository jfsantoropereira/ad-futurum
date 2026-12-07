// End-to-end rehearsal of the landing through the real server entry point
// (startServer, ADF_WORLD=open, ADF_LANDING=on) on a COPY of a live backup.
//
//   node tools/landing/rehearse-world.mjs [--backup <adf-*.db>] [--data <dir>] [--close-in <s>]
//        [--src <tree>] [--holds layout] [--reactor-drive]
//
// --src runs the server of another tree (an export of an older commit, say) on the copy.
// --holds layout loads the layout holds: 300 Fold arrays and two banks; banks only;
// the excavator, Mule and fabricator that once wedged; and two small mixed holds.
// --reactor-drive also sends a Pup to a public reactor and back (an hour of wall time).
//
// 1. Copies the backup (default: the newest /home/admin/adf-backups/hourly/adf-*.db)
//    to <data>/adf.db (default adf-market/data/landing/e2e) and never opens the original.
// 2. Opens the copy once with the store (the server's own migrations), loads test
//    cargo into the five players' ships (published founder designs), makes a
//    session for each player, and moves the window's close to --close-in seconds
//    from now (default 150).
// 3. Starts the server in a child that is SIGKILLed when it begins to record the
//    landing, after the world has applied it; shows what that leaves.
// 4. Starts the server here: the landing job completes the record.
// 5. Checks the landed plots and things, the exhibit, a restart, a player driving
//    a vehicle to a public reactor and back, the economy audit and the balances,
//    and integrity_check and foreign_key_check.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : fallback;
};
const root = path.resolve(option('src', path.join(here, '../..')));
process.env.ADF_WORLD = 'open';
process.env.ADF_LANDING = 'on';


// The server, killed as it starts to write the landing's record.
async function child(data) {
  const proto = DatabaseSync.prototype, prepare = proto.prepare;
  proto.prepare = function (query) {
    const statement = prepare.call(this, query);
    if (!/^\s*INSERT INTO landings\b/.test(query)) return statement;
    return new Proxy(statement, { get(target, key) {
      if (key !== 'run') return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
      return () => {
        process.stdout.write('@@record\n');
        process.kill(process.pid, 'SIGKILL');
      };
    } });
  };
  const { startServer } = await import(path.join(root, 'server/index.js'));
  await startServer({ dataDir: data, port: 0, dev: false });
  process.stdout.write('@@started\n');
  await new Promise(() => {});
}

function readOnly(file, fn) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return fn((query, ...a) => db.prepare(query).all(...a).map((row) => ({ ...row }))); } finally { db.close(); }
}

function checks(file, label) {
  return readOnly(file, (all) => {
    const tables = all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(({ name }) => name);
    const counts = Object.fromEntries(tables.map((name) => [name, all(`SELECT COUNT(*) AS n FROM "${name}"`)[0].n]));
    const out = { integrity_check: all('PRAGMA integrity_check').map((r) => r.integrity_check).join(' '),
      foreign_key_check: all('PRAGMA foreign_key_check').length, counts };
    console.log(`\n== ${label}: integrity ${out.integrity_check}, foreign keys ${out.foreign_key_check} problems`);
    return out;
  });
}

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** What the landing made, as stored: plots, records and the landed things' fixed fields. */
function landedState(file) {
  return readOnly(file, (all) => ({
    parcels: all("SELECT * FROM world_parcels WHERE id LIKE 'plot-%' ORDER BY id"),
    landings: all('SELECT * FROM landings ORDER BY ship_id'),
    windows: all('SELECT * FROM landing_windows ORDER BY closes_at'),
    times: all('SELECT closes_at, time FROM landing_times ORDER BY closes_at'),
    things: all("SELECT id, site, owner_id, design_id, json FROM things WHERE id LIKE 'land-%' ORDER BY id").map(({ json, ...row }) => {
      const thing = JSON.parse(json);
      return { ...row, kind: thing.kind, deployed: thing.deployed };
    }),
  }));
}

async function parent() {
  const hourly = '/home/admin/adf-backups/hourly';
  const backup = path.resolve(option('backup', path.join(hourly, readdirSync(hourly).filter((f) => /^adf-.*\.db$/.test(f)).sort().at(-1))));
  const data = path.resolve(option('data', path.join(root, 'data/landing/e2e')));
  const file = path.join(data, 'adf.db');
  if (file === backup) throw new Error('the copy must not be the backup');
  mkdirSync(data, { recursive: true });
  for (const name of readdirSync(data)) if (name.startsWith('adf.db')) rmSync(path.join(data, name));
  copyFileSync(backup, file);
  console.log(`backup ${backup}\ncopy   ${file}`);
  const before = checks(file, 'the copy as backed up');

  // ---- 2. Cargo, sessions and the window -----------------------------------
  const { openStore } = await import(path.join(root, 'server/storage.js'));
  let store = openStore(data, 7);
  // The founder's designs as the server will seed them at its start (new ones, the fabricator's, included).
  const { seedSeason0 } = await import(path.join(root, 'server/season0.js'));
  seedSeason0(store, path.join(root, 'content/season0'));
  // By seed file: a backup's stored stats may be of an older version until the server refreshes them.
  const seedFile = { 'Battery bank': 'battery-bank.json', 'Solar array': 'solar-array.json', Pup: 'starter-buggy.json',
    'Fold array': 'fold-array.json', Badger: 'excavator.json', Mule: 'hauler.json', Fabricator: 'fabricator.json' };
  const founderDesign = (name) => store.seededDesign(seedFile[name]).id;
  const bank = founderDesign('Battery bank'), solar = founderDesign('Solar array'), pup = founderDesign('Pup');
  const names = { [bank]: 'Battery bank', [solar]: 'Solar array', [pup]: 'Pup' };
  const players = readOnly(file, (all) => all('SELECT id, name FROM players WHERE has_ship = 1 ORDER BY rowid'));
  let cargo = [
    [[1, bank, -1, 1], [1, solar, -1, 1], [1, pup, -1, 1]],
    [[1, bank, -1, 1], [1, pup, -1, 2]],
    [[1, solar, -1, 1], [1, bank, -1, 1], [1, pup, -1, 1]],
    [[1, bank, 0, 1], [1, solar, 1, 1], [1, pup, 2, 1]],
    [[1, bank, -1, 1], [1, pup, -1, 2], [2, solar, -1, 1]],
  ];
  if (option('holds') === 'layout') {
    const fold = founderDesign('Fold array'), digger = founderDesign('Badger'), mule = founderDesign('Mule'), fab = founderDesign('Fabricator');
    Object.assign(names, { [fold]: 'Fold array', [digger]: 'Badger', [mule]: 'Mule', [fab]: 'Fabricator' });
    cargo = [
      [[1, fold, -1, 300], [1, bank, -1, 2]],
      [[1, bank, -1, 12]],
      [[1, digger, -1, 1], [1, mule, -1, 1], [1, fab, -1, 1]],
      [[1, bank, 0, 1], [1, solar, 1, 1], [1, pup, 2, 1]],
      [[1, bank, -1, 1], [1, pup, -1, 2], [2, solar, -1, 1]],
    ];
  }
  const tokens = new Map();
  store.transaction(() => players.forEach((player, i) => {
    for (const [number, design, slot, qty] of cargo[i]) store.setCargo(store.ship(player.id, number).id, design, slot, qty);
    tokens.set(player.id, store.createSession(player.id, 'landing rehearsal', Date.now()).token);
  }));
  store.close();
  const closesAt = new Date(Date.now() + Number(option('close-in', 150)) * 1000).toISOString();
  { const db = new DatabaseSync(file); db.prepare('UPDATE world SET closes_at = ? WHERE season = 1').run(closesAt); db.close(); }
  console.log(`cargo: ${players.map((p, i) => `${p.name}: ${cargo[i].map(([n, d, slot, q]) => `#${n} ${q}x ${names[d]}${slot >= 0 ? '@' + slot : ''}`).join(', ')}`).join('; ')}`);
  console.log(`window closes ${closesAt}`);
  const prepared = checks(file, 'after the server\'s migrations, cargo and sessions');
  writeFileSync(path.join(data, 'rehearsal.json'), JSON.stringify({ tokens: [...tokens], prepared, pup, names, closesAt }));

  // ---- 3. Killed between the world's landing and the record -----------------
  const started = Date.now();
  const proc = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child-kill', data, '--src', root], { stdio: ['ignore', 'pipe', 'pipe'] });
  let seen = '', errors = '';
  proc.stdout.on('data', (chunk) => { seen += chunk; });
  proc.stderr.on('data', (chunk) => { errors += chunk; });
  const exit = await Promise.race([new Promise((resolve) => proc.on('exit', (code, signal) => resolve({ code, signal }))),
    sleep(15 * 60000).then(() => { proc.kill('SIGKILL'); return { timeout: true }; })]);
  console.log(`\n== 3. child: ${JSON.stringify(exit)} after ${Math.round((Date.now() - started) / 1000)} s; markers ${JSON.stringify(seen.trim().split('\n'))}`);
  if (errors.trim()) console.log('child stderr (last lines):\n' + errors.trim().split('\n').slice(-8).join('\n'));
  const killed = landedState(file);
  console.log(`left behind: ${killed.parcels.length} plots, ${killed.things.length} landed things, ${killed.landings.length} landing records, ${killed.windows.length} windows, landing time ${JSON.stringify(killed.times)}`);
  checks(file, 'after the kill');

  // ---- 4. The next start completes it ---------------------------------------
  const { startServer } = await import(path.join(root, 'server/index.js'));
  let server = await startServer({ dataDir: data, port: 0, dev: false });
  let { world } = server;
  store = server.store;
  for (let i = 0; i < 600 && !store.landingWindow(closesAt); i++) await sleep(500);
  const window = store.landingWindow(closesAt);
  if (!window) throw new Error('the landing was not recorded');
  console.log(`\n== 4. second start: window recorded at landing time ${new Date(window.time).toISOString()} (${window.time === Date.parse(closesAt) ? 'the close' : 'not the close'}); landed ${window.landed.length}, empty ${window.empty.length}, waiting ${window.waiting.length}, kept ${window.kept.length}`);
  const landed = landedState(file);
  console.log(`plots ${landed.parcels.length}, things ${landed.things.length}; the same plots and things the killed run made: ${digest([killed.parcels, killed.things]) === digest([landed.parcels, landed.things])}`);

  // ---- 5. What landed ---------------------------------------------------------
  const { describeCargo, LANDING } = await import(path.join(root, 'server/landing.js'));
  const { loadTerrainModel } = await import(path.join(root, 'shared/terrain/node.js'));
  const terrain = await loadTerrainModel('jezero');
  const spots = Object.fromEntries(['jezero', 'korolev'].map((site) => [site, JSON.parse(readFileSync(path.join(root, `content/landing/${site}.json`), 'utf8'))]));
  const records = store.landings(), shipName = new Map();
  for (const p of players) for (const n of [1, 2, 3]) shipName.set(store.ship(p.id, n).id, `${p.name}#${n}`);
  const radii = describeCargo(store, records.flatMap(({ things }) => things.map(({ design_id }) => design_id)));
  let problems = 0;
  console.log('\n== 5. landed');
  for (const record of records) {
    const spot = spots[record.site].spots.find((s) => s.pos[0] === (record.rect[0] + record.rect[2]) / 2 && s.pos[1] === (record.rect[1] + record.rect[3]) / 2);
    const heights = [];
    for (let x = record.rect[0]; x <= record.rect[2]; x += 20) for (let z = record.rect[1]; z <= record.rect[3]; z += 20) heights.push(terrain.heightAt(x, z));
    console.log(`${shipName.get(record.ship_id)} -> ${record.site} ${spot?.id ?? '(not a listed spot!)'} ${JSON.stringify(spot?.pos)}, ground ${Math.min(...heights).toFixed(1)}..${Math.max(...heights).toFixed(1)} m, ${spot?.reactor_m} m drive to the reactors`);
    const few = record.things.length <= 12;
    const kept = window.kept.filter(({ ship_id }) => ship_id === record.ship_id);
    const tallied = (list) => Object.entries(list.reduce((m, x) => ({ ...m, [x]: (m[x] ?? 0) + 1 }), {})).map(([k, v]) => `${v} ${k}`).join(', ') || 'nothing';
    console.log(`   placed: ${tallied(record.things.map(({ design_id }) => names[design_id] ?? 'Starship'))}; left in the hold: ${tallied(kept.map(({ design_id, reason }) => `${names[design_id] ?? design_id} (${reason})`))}`);
    for (const { id, design_id, pos } of record.things) {
      const { thing } = world.get(id), spec = radii.get(design_id);
      const full = thing.state.battery_Wh;
      // Anything not of this landing whose keep-out (26 m at most in the exhibit) could reach this one's.
      const neighbours = world.near(record.site, pos, Math.min(128, spec.radius_m + 26)).things
        .filter(({ thing: other }) => other.id !== id && !record.things.some((t) => t.id === other.id));
      const ok = thing.deployed && thing.owner.id === record.account_id && thing.state.pos[0] === pos[0] && thing.state.pos[1] === pos[1] && !neighbours.length;
      if (!ok) problems++;
      if (few || !ok) console.log(`   ${id.replace(record.ship_id, '<ship>').padEnd(16)} ${(names[design_id] ?? 'Starship').padEnd(13)} ${thing.kind.padEnd(9)} deployed=${thing.deployed} battery ${full.toFixed(1)} Wh at ${JSON.stringify(pos)} ground ${terrain.heightAt(...pos).toFixed(2)} m; others within reach ${neighbours.length}${ok ? '' : '  <-- problem'}`);
    }
  }
  const things = readOnly(file, (all) => all("SELECT id, design_id, json FROM things WHERE id LIKE 'land-%'"));
  const { computeDesign } = await import(path.join(root, 'shared/design.js'));
  const { machineModel } = await import(path.join(root, 'shared/sim/model.js'));
  let outsideCharge = 0;
  for (const { id, design_id } of things) {
    const design = store.stage.design(design_id), stats = store.stage.designStats(design_id, 2) ?? computeDesign(design);
    const capacity = machineModel(stats, design).battery_Wh, have = world.get(id).thing.state.battery_Wh;
    if (Math.abs(have - capacity * LANDING.charge_fraction) > Math.max(1, capacity * 0.01) && !id.endsWith('-ship')) outsideCharge++;
  }
  console.log(`placement and layout problems: ${problems}; landed things outside 1% of capacity around ${LANDING.charge_fraction * 100}% charge now: ${outsideCharge} of ${things.length}`);

  // The exhibit: FOUNDER's machines over a minute of world time.
  const founder = store.ensureFounder().id;
  const exhibit = readOnly(file, (all) => all("SELECT id FROM things WHERE owner_id = ? AND json LIKE '%\"kind\":\"machine\"%' ORDER BY id", founder)).map(({ id }) => id);
  const look = () => new Map(exhibit.map((id) => { const { thing } = world.get(id); return [id, { status: thing.status, reason: thing.reason, pos: thing.state.pos.join(), seq: thing.plan_seq }]; }));
  const first = look();
  await sleep(60000);
  const second = look();
  const tally = (m) => [...m.values()].reduce((t, { status }) => ({ ...t, [status]: (t[status] ?? 0) + 1 }), {});
  const moved = exhibit.filter((id) => first.get(id).pos !== second.get(id).pos || first.get(id).seq !== second.get(id).seq).length;
  const reasons = [...second.values()].filter(({ status }) => status === 'stopped').reduce((t, { reason }) => ({ ...t, [reason]: (t[reason] ?? 0) + 1 }), {});
  console.log(`\n== exhibit: ${exhibit.length} FOUNDER machines; status now ${JSON.stringify(tally(second))}, stopped for ${JSON.stringify(reasons)}; ${moved} moved or replanned in the last minute`);

  // ---- A restart changes nothing ---------------------------------------------
  const a = landedState(file);
  await server.close();
  server = await startServer({ dataDir: data, port: 0, dev: false });
  ({ world } = server);
  store = server.store;
  await sleep(5000);
  const b = landedState(file);
  console.log(`\n== restart: plots, records, windows, landing time and landed things ${digest(a) === digest(b) ? 'unchanged' : 'CHANGED'} (${digest(a)} / ${digest(b)})`);

  await edgeDrives({ server, tokens, records, shipName, names });
  await finish({ server, data, file, tokens, pup, spots, shipName, records, prepared });
  void before;
}

/** Every landed machine that drives, out past the nearest edge of its plot and back, through the HTTP API as its owner. */
async function edgeDrives({ server, tokens, records, shipName, names }) {
  const { store, world } = server, url = `http://127.0.0.1:${server.port}`;
  const { computeDesign } = await import(path.join(root, 'shared/design.js'));
  const { machineModel } = await import(path.join(root, 'shared/sim/model.js'));
  const drives = (design_id) => {
    const design = store.stage.design(design_id), stats = store.stage.designStats(design_id, 2) ?? computeDesign(design);
    const model = machineModel(stats, design);
    return design.kind !== 'structure' && model.wheels.length > 0 && model.drive_W > 0;
  };
  const call = (owner) => async (method, route, body) => {
    const res = await fetch(url + route, { method, headers: { Authorization: `Bearer ${tokens.get(owner)}`, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const machines = records.flatMap((record) => record.things.filter(({ design_id }) => drives(design_id)).map((thing) => {
    const [x0, z0, x1, z1] = record.rect, p = thing.pos, gaps = [p[0] - x0, x1 - p[0], p[1] - z0, z1 - p[1]], k = gaps.indexOf(Math.min(...gaps));
    const out = [k === 0 ? x0 - 6 : k === 1 ? x1 + 6 : p[0], k === 2 ? z0 - 6 : k === 3 ? z1 + 6 : p[1]];
    return { ...thing, owner: record.account_id, ship: shipName.get(record.ship_id), out, results: [] };
  }));
  console.log(`\n== edge drives: ${machines.length} landed machines, each out past the nearest edge of its plot and back`);
  for (const leg of ['out', 'back']) {
    for (const m of machines) {
      const set = await call(m.owner)('PUT', `/api/machines/${m.id}/program`, { steps: [{ kind: 'go_to', pos: leg === 'out' ? m.out : m.pos }] });
      if (set.status !== 200) m.results.push(`${leg}: refused ${set.status} ${JSON.stringify(set.body)}`);
    }
    const deadline = Date.now() + 20 * 60000;
    for (;;) {
      await sleep(5000);
      const states = machines.map((m) => world.get(m.id).thing);
      if (states.every(({ status }) => !['running', 'waiting'].includes(status)) || Date.now() > deadline) {
        states.forEach((t, i) => machines[i].results.push(`${leg}: ${t.status}/${t.reason} at ${t.state.pos.map((v) => Math.round(v * 10) / 10)}`));
        break;
      }
    }
  }
  for (const m of machines) {
    const ok = m.results.every((r) => r.includes('stopped/done'));
    console.log(`   ${m.ship} ${names[m.design_id] ?? m.design_id} ${m.id.split('-').at(-1)} from ${m.pos} to ${m.out}: ${m.results.join('; ')}${ok ? '' : '  <-- problem'}`);
  }
}

async function finish({ server, data, file, tokens, pup, spots, shipName, records, prepared, resumed = false }) {
  const { store, world } = server;
  const { describeCargo } = await import(path.join(root, 'server/landing.js'));
  const url = `http://127.0.0.1:${server.port}`;
  let drive = null;
  if (args.includes('--reactor-drive')) drive = await reactorDrive({ server, tokens, pup, spots, shipName, records, resumed });
  // ---- Pay and give between two landed players ----------------------------------
  await payAndGive({ server, tokens, pup, shipName, records, drive });
  // ---- The economy ------------------------------------------------------------
  await economy({ server, file, prepared });
}

async function reactorDrive({ server, tokens, pup, spots, shipName, records, resumed }) {
  const { store } = server;
  const { describeCargo } = await import(path.join(root, 'server/landing.js'));
  // ---- A player drives a vehicle to a public reactor and back ---------------
  const reactors = spots.jezero.public_reactors.positions.map(({ pos }, i) => ({ id: `public-jezero-reactor-${i + 1}`, pos }));
  const pups = records.flatMap((r) => r.things.filter((t) => t.design_id === pup).map((t) => ({ ...t, record: r,
    reactor_m: spots[r.site].spots.find((s) => s.pos[0] === (r.rect[0] + r.rect[2]) / 2 && s.pos[1] === (r.rect[1] + r.rect[3]) / 2)?.reactor_m })))
    .filter((t) => t.record.site === 'jezero').sort((x, y) => x.reactor_m - y.reactor_m);
  const drive = pups[0], token = tokens.get(drive.record.account_id), url = `http://127.0.0.1:${server.port}`;
  const reactorRadius = describeCargo(store, [store.seededDesign('reactor-unit.json').id]).get(store.seededDesign('reactor-unit.json').id).radius_m;
  // Where to charge: the first point on the line from the middle reactor toward the plot
  // that is outside every reactor's keep-out; the source is the reactor nearest it.
  const middle = reactors[1].pos, away = Math.hypot(drive.pos[0] - middle[0], drive.pos[1] - middle[1]);
  let port = middle;
  for (let d = reactorRadius; d < away; d += 1) {
    port = middle.map((v, i) => Math.round(v + (drive.pos[i] - v) * d / away));
    if (reactors.every(({ pos }) => Math.hypot(pos[0] - port[0], pos[1] - port[1]) >= reactorRadius + 3)) break;
  }
  const reactor = reactors.toSorted((x, y) => Math.hypot(x.pos[0] - port[0], x.pos[1] - port[1]) - Math.hypot(y.pos[0] - port[0], y.pos[1] - port[1]))[0];
  const steps = [{ kind: 'go_to', pos: port }, { kind: 'charge', source: reactor.id, to_fraction: 1 }, { kind: 'go_to', pos: drive.pos }];
  const call = async (method, route, body) => {
    const res = await fetch(url + route, { method, headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  console.log(`\n== drive: ${shipName.get(drive.record.ship_id)}'s Pup ${drive.id} from ${JSON.stringify(drive.pos)} to ${reactor.id} at ${JSON.stringify(reactor.pos)} (port ${JSON.stringify(port)}, ${Math.round(away)} m straight) and back`);
  const current = await call('GET', `/api/machines/${drive.id}`);
  if (resumed && ['running', 'waiting'].includes(current.body.thing?.status)) console.log(`resumed: ${current.body.thing.status} at ${current.body.thing.state.pos.map(Math.round)}`);
  else {
    const set = await call('PUT', `/api/machines/${drive.id}/program`, { steps });
    console.log(`program_set: ${set.status} ${set.status === 200 ? set.body.thing?.status : JSON.stringify(set.body)}`);
  }
  let last = '', reached = resumed && Number(option('reached', 0)) === 1, back = false;
  const deadline = Date.now() + Number(option('drive-min', 25)) * 60000;
  while (Date.now() < deadline) {
    await sleep(10000);
    const { body } = await call('GET', `/api/machines/${drive.id}`);
    const t = body.thing, pos = t.state.pos;
    const line = `${t.status}/${t.reason ?? ''} pc=${t.pc ?? body.program?.pc ?? '?'} at ${pos.map(Math.round).join(',')} battery ${t.state.battery_Wh.toFixed(0)} Wh`;
    if (line !== last) console.log(`   ${new Date().toISOString().slice(11, 19)} ${line}`);
    last = line;
    if (Math.hypot(pos[0] - port[0], pos[1] - port[1]) < 20) reached = true;
    if (reached && Math.hypot(pos[0] - drive.pos[0], pos[1] - drive.pos[1]) < 5) back = true;
    if (t.status !== 'running' && t.status !== 'waiting' && (back || t.reason)) break;
  }
  const recharges = await call('GET', `/api/machines/${drive.id}/recharges`);
  reached ||= Boolean(recharges.body.recharges?.some(({ source_id }) => source_id === reactor.id));
  console.log(`reached the reactor: ${reached}; back on its plot: ${back}; recharges: ${JSON.stringify(recharges.body.recharges?.map(({ source_id, charged_J, lost_J }) => ({ source_id, charged_J: Math.round(charged_J), lost_J: Math.round(lost_J) })))}`);
  return drive;
}

async function payAndGive({ server, tokens, pup, shipName, records, drive }) {
  const { world } = server, url = `http://127.0.0.1:${server.port}`;
  const as = (owner) => async (method, route, body) => {
    const res = await fetch(url + route, { method, headers: { Authorization: `Bearer ${tokens.get(owner)}`, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const owners = [...new Set(records.filter((r) => r.site === 'jezero').map((r) => r.account_id))];
  const payee = owners.find((o) => records.some((r) => r.account_id === o && r.things.some((t) => t.design_id === pup && t.id !== drive?.id)));
  const payer = owners.find((o) => o !== payee);
  const name = (id) => [...shipName.entries()].find(([ship]) => records.some((r) => r.ship_id === ship && r.account_id === id))?.[1]?.split('#')[0] ?? id;
  const account = async (owner) => (await as(owner)('GET', `/api/balances/${owner}`)).body.balances.find((b) => b.site === 'jezero');
  const show = async (label) => console.log(`${label}: ${name(payer)} ${JSON.stringify(await account(payer))}; ${name(payee)} ${JSON.stringify(await account(payee))}`);
  console.log(`\n== pay and give: ${name(payer)} pays ${name(payee)} 1 MJ; ${name(payee)} gives ${name(payer)} a Pup`);
  await show('before');
  const paid = await as(payer)('POST', '/api/pay', { to: payee, site: 'jezero', J: 1000000 });
  console.log(`pay: ${paid.status} ${JSON.stringify(paid.body)}`);
  const gift = records.find((r) => r.account_id === payee && r.things.some((t) => t.design_id === pup && t.id !== drive?.id))
    .things.find((t) => t.design_id === pup && t.id !== drive?.id);
  const offer = await as(payee)('POST', '/api/gifts', { thing: gift.id, to: payer });
  console.log(`give ${gift.id}: ${offer.status} ${JSON.stringify(offer.body)}`);
  const accepted = offer.status === 201 ? await as(payer)('POST', `/api/gifts/${offer.body.id ?? offer.body.gift?.id}/accept`) : null;
  console.log(`accept: ${accepted?.status} ${JSON.stringify(accepted?.body)}`);
  console.log(`the Pup now belongs to: ${world.get(gift.id).thing.owner.name}`);
  await show('after');
}

async function economy({ server, file, prepared }) {
  const { store, world } = server, url = `http://127.0.0.1:${server.port}`;
  const { auditEconomy } = await import(path.join(root, 'server/econ/audit.js'));
  const violations = auditEconomy({ econ: store.econ, world });
  console.log(`\n== economy audit: ${Array.isArray(violations) ? violations.length : JSON.stringify(violations).slice(0, 400)} violations${Array.isArray(violations) && violations.length ? ' ' + JSON.stringify(violations.slice(0, 5)) : ''}`);
  for (const site of ['jezero', 'korolev']) {
    const accounts = store.econ.balances?.(site) ?? null;
    const reads = accounts ?? (await (await fetch(`${url}/api/sites/${site}/balances`)).json());
    const banks = world.bankEnergy(site, reads.time);
    const rows = reads.balances.map(({ owner, balance_J, bank_J, title_J }) => ({ owner: owner.name, balance_J, bank_J, title_J,
      world_J: Math.floor(banks.get(owner.id) ?? 0), equal: balance_J === Math.floor(banks.get(owner.id) ?? 0) + title_J }));
    console.log(`${site}: total ${reads.total_J} J; ${JSON.stringify(rows)}`);
  }
  await server.close();
  const after = checks(file, 'at the end');
  const changed = Object.keys(after.counts).filter((k) => after.counts[k] !== prepared.counts[k])
    .map((k) => `${k} ${prepared.counts[k] ?? '-'} -> ${after.counts[k]}`);
  console.log(`row counts changed since the cargo was loaded: ${changed.join(', ')}`);
}

async function resume() {
  const data = path.resolve(option('data', path.join(root, 'data/landing/e2e'))), file = path.join(data, 'adf.db');
  let saved = {};
  try { saved = JSON.parse(readFileSync(path.join(data, 'rehearsal.json'), 'utf8')); } catch {}
  const { startServer } = await import(path.join(root, 'server/index.js'));
  const server = await startServer({ dataDir: data, port: 0, dev: false });
  const { store } = server, shipName = new Map(), tokens = new Map();
  for (const p of readOnly(file, (all) => all('SELECT id, name FROM players WHERE has_ship = 1'))) {
    for (const n of [1, 2, 3]) shipName.set(store.ship(p.id, n).id, `${p.name}#${n}`);
    tokens.set(p.id, store.createSession(p.id, 'landing rehearsal', Date.now()).token);
  }
  const pup = store.seededDesign('starter-buggy.json').id;
  const spots = Object.fromEntries(['jezero', 'korolev'].map((site) => [site, JSON.parse(readFileSync(path.join(root, `content/landing/${site}.json`), 'utf8'))]));
  console.log(`\n== resumed on ${file}`);
  await finish({ server, data, file, tokens, pup, spots, shipName, records: store.landings(),
    prepared: saved.prepared ?? checks(file, 'at the resume'), resumed: true });
}

if (args.includes('--child-kill')) await child(option('child-kill'));
else if (args.includes('--resume')) await resume();
else await parent();
