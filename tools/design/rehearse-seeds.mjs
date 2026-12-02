// Compare two frozen-clock boots on independent copies of the latest hourly backup.
// Usage: node tools/design/rehearse-seeds.mjs <commit with previous Season 0 designs>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { loadElevation } from '../../server/elevation.js';
import { describeCargo } from '../../server/landing.js';
import { seedSeason0 } from '../../server/season0.js';
import { openStore } from '../../server/storage.js';
import { makeWorld } from '../../server/world.js';
import { designContent } from '../../server/input.js';

const [base] = process.argv.slice(2);
if (!base) throw new Error('Pass the git commit with the previous Season 0 designs');
const root = fileURLToPath(new URL('../../', import.meta.url));
const relative = 'content/season0', current = join(root, relative);
const files = readdirSync(current).filter((file) => file.endsWith('.json') && !file.startsWith('site-'));
const previous = new Map();
for (const file of files) {
  const body = execFileSync('git', ['show', `${base}:${relative}/${file}`], { cwd: root, encoding: 'utf8' });
  if (designContent(JSON.parse(body)).id !== designContent(JSON.parse(readFileSync(join(current, file)))).id) previous.set(file, body);
}
assert.ok(previous.size, 'No changed designs to rehearse');

const archive = (process.env.ADF_BACKUPS || 'backups/hourly');
const latest = readdirSync(archive).filter((file) => /^adf-\d{8}T\d{4}Z\.db$/.test(file)).sort().at(-1);
assert.ok(latest, 'No hourly backup available');
const source = join(archive, latest);
const data = join(root, 'data');
mkdirSync(data, { recursive: true });
const dir = mkdtempSync(join(data, 'design-seeds-'));
const terrain = await loadElevation(root, undefined, 'open');

async function boot(label) {
  const work = join(dir, label);
  mkdirSync(work);
  const dbPath = join(work, 'adf.db'), content = join(work, relative);
  copyFileSync(source, dbPath);
  cpSync(current, content, { recursive: true });
  cpSync(join(root, 'content/landing'), join(work, 'content/landing'), { recursive: true });
  if (label === 'control') for (const [file, body] of previous) writeFileSync(join(content, file), body);
  const sql = new DatabaseSync(dbPath);
  const store = openStore(work, 7);
  let world;
  try {
    const sites = sql.prepare('SELECT site,provider,version FROM world_sites ORDER BY site').all();
    for (const { site, provider, version } of sites) {
      assert.deepEqual([terrain.get(site)?.name, terrain.get(site)?.version], [provider, version], site);
    }
    const actualHolds = sql.prepare('SELECT * FROM ship_cargo ORDER BY ship_id, slot, design_id').all();
    const ids = new Map([...previous.keys()].map((file) => [file, store.seededDesign(file)?.id]));
    const oldJSON = new Map([...ids.values()].filter(Boolean).map((id) => [id, store.stage.design(id)]));
    const player = store.createPlayer('Design Seed Rehearsal');
    const ship = store.ship(player.id, 1);
    const dryRunCargo = ['battery-bank.json', 'grader.json']
      .map((file) => store.seededDesign(file)?.id).filter(Boolean);
    for (const id of dryRunCargo) store.setCargo(ship.id, id, -1, 1);
    const hold = store.manifest(ship.id);

    const seeds = seedSeason0(store, content);
    const time = sql.prepare('SELECT observed FROM world_runtime').get().observed;
    world = await makeWorld(store, terrain, { mode: 'open', auto: false, now: () => time, seeds });
    let turns = 0;
    while (world.runTurn()) assert.ok(++turns < 10000, 'world did not quiesce');
    assert.deepEqual(store.manifest(ship.id), hold);
    assert.deepEqual(sql.prepare('SELECT * FROM ship_cargo WHERE ship_id <> ? ORDER BY ship_id, slot, design_id').all(ship.id), actualHolds);
    for (const [, id] of ids) {
      if (!id) continue;
      assert.ok(store.design(id), id);
      assert.deepEqual(store.stage.design(id), oldJSON.get(id), id);
    }
    const described = describeCargo(store, dryRunCargo);
    for (const id of dryRunCargo) assert.equal(described.get(id)?.ok, true, id);
    const integrity = sql.prepare('PRAGMA integrity_check').get().integrity_check;
    assert.equal(integrity, 'ok');
    assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);

    const things = new Map(sites.flatMap(({ site }) => [...store.stage.things(site)]).map((thing) => [thing.id, thing]));
    const replacements = [];
    for (const [file, id] of ids) {
      const next = store.seededDesign(file).id;
      if (!id || id === next) continue;
      assert.equal(store.seededDesign(`${file}@${id}`).id, id, file);
      replacements.push({ file, previous: id, current: next });
    }
    return { time, sites: sites.map(({ site }) => site), actualHolds: actualHolds.length,
      synthetic_cargo_pieces: dryRunCargo.length, replacements, things };
  } finally {
    world?.close();
    store.close();
    sql.close();
  }
}

const control = await boot('control'), updated = await boot('updated');
const byOld = new Map(updated.replacements.map((row) => [row.previous, row]));
const replaced = [], machines = [];
for (const thing of control.things.values()) {
  const replacement = byOld.get(thing.design_id);
  if (!replacement) continue;
  const actual = updated.things.get(thing.id);
  assert.ok(actual, thing.id);
  assert.equal(actual.design_id, thing.kind === 'machine' ? thing.design_id : replacement.current, thing.id);
  if (thing.kind === 'machine') {
    assert.deepEqual(actual.state, thing.state, thing.id);
    assert.deepEqual(actual.program, thing.program, thing.id);
    assert.deepEqual(actual.plan, thing.plan, thing.id);
    machines.push(thing.id);
  } else {
    assert.deepEqual(actual.state.pos, thing.state.pos, thing.id);
    const delta = actual.state.battery_Wh - thing.state.battery_Wh;
    replaced.push({ id: thing.id, file: replacement.file, battery_delta_Wh: delta });
  }
}

if (previous.has('grader.json')) assert.ok(machines.some((id) => id.includes('-machine-grader-')));
if (previous.has('battery-bank.json')) assert.ok(replaced.some(({ file }) => file === 'battery-bank.json'));
const energyChanges = replaced.filter(({ battery_delta_Wh }) => Math.abs(battery_delta_Wh) > 1e-6);
console.log(JSON.stringify({ source, dir, time: updated.time, sites: updated.sites, changed_files: previous.size,
  archived_seeds: updated.replacements, integrity: 'ok', foreign_key_errors: 0,
  actual_hold_rows_preserved: updated.actualHolds, synthetic_cargo_pieces_preserved: updated.synthetic_cargo_pieces,
  machines_kept_old_design_and_program: machines, placements_adopted_new_design: replaced.length,
  placement_battery_deltas: energyChanges,
}, null, 2));
