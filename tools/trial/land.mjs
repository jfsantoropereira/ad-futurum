#!/usr/bin/env node
// Land a chosen set of trial accounts' ships directly onto Mars without closing
// the live launch window (keeping phase='open' for real players).
//
// Run with the target server STOPPED:
//   node tools/trial/land.mjs --root /path/to/app --data /path/to/data --accounts Name1,Name2,...
//
// Uses the real planLanding(), world.landShips() and store.recordShips() in one
// atomic transaction, then verifies auditEconomy() is clean.
import path from 'node:path';
import { openStore } from '../../server/storage.js';
import { seedSeason0 } from '../../server/season0.js';
import { loadElevation } from '../../server/elevation.js';
import { makeWorld } from '../../server/world.js';
import { makeMarketRuntime } from '../../server/econ/market.js';
import { makeLanding, loadSpots, loadTowards, loadKeepOuts } from '../../server/landing.js';
import { loadSiteAreas } from '../../server/world-land.js';
import { SITES } from '../../server/input.js';
import { auditEconomy } from '../../server/econ/audit.js';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : null;
}

const root = path.resolve(arg('root') || path.resolve(new URL('../../', import.meta.url).pathname));
const dataDir = path.resolve(arg('data') || path.join(root, 'data'));
const rawAccounts = arg('accounts');
const shipFilter = arg('ship') ? Number(arg('ship')) : null;
const dryRun = process.argv.includes('--dry-run');

if (!rawAccounts) {
  console.error('Usage: node tools/trial/land.mjs --root <dir> --data <dir> --accounts Name1,Name2,... [--ship 1] [--dry-run]');
  process.exit(2);
}

const wanted = new Set(rawAccounts.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
process.env.ADF_WORLD = 'open';

const store = openStore(dataDir, 7);
const seasonDir = path.join(root, 'content/season0');
const seeds = seedSeason0(store, seasonDir);
const providers = await loadElevation(root);
const market = makeMarketRuntime(store.econ);
const siteAreas = loadSiteAreas(SITES, seasonDir);

const stage = await makeWorld(store, providers, {
  seeds,
  areas: siteAreas,
  meter: market.meter,
  owed: market.bankFloor,
  timers: market.timers,
  socket: market.socket,
  lessor: market.lessor,
  delivery: market.delivery,
  energyDelivery: market.energyDelivery,
  ownerChanged: market.ownerChanged,
});
market.attach(stage);

try {
  const spotsDir = path.join(root, 'content/landing');
  const areaPolygons = Object.fromEntries([...siteAreas].map(([site, list]) => [site, list.map(({ polygon }) => polygon)]));
  const landing = makeLanding({
    store,
    world: stage,
    env: { ...process.env, ADF_LANDING: 'on' },
    spots: loadSpots(spotsDir),
    towards: loadTowards(spotsDir),
    keepOuts: loadKeepOuts(spotsDir),
    areas: areaPolygons,
    terrain: providers,
    clock: stage.time,
  });
  await landing.ready;

  const full = store.landingInput();
  const matchedShips = full.ships.filter((s) =>
    (wanted.has(s.owner.name.toLowerCase()) || wanted.has(s.owner.id.toLowerCase())) &&
    (shipFilter === null || s.number === shipFilter)
  );
  const shipIds = new Set(matchedShips.map((s) => s.id));
  const input = {
    ships: matchedShips,
    cargo: full.cargo.filter((c) => shipIds.has(c.ship_id)),
    landed: full.landed,
  };

  // Ensure landing time is >= latest committed world time and <= now()
  let time = Date.now();
  const latest = store.stage?.latestTime?.() ?? 0;
  if (latest > time) {
    await new Promise((r) => setTimeout(r, latest - time + 50));
    time = Date.now();
  }

  const planned = landing.plan(time, { input });
  console.log(`Planned at ${new Date(time).toISOString()}: ${planned.landings.length} to land, ${planned.waiting.length} waiting, ${planned.empty.length} empty, ${planned.kept.length} kept, ${planned.unreached.length} unreached`);
  for (const item of planned.landings) {
    const kept = planned.kept.filter((k) => k.ship_id === item.ship_id);
    const unreached = planned.unreached.filter((u) => u.ship_id === item.ship_id);
    console.log(`  - ${item.owner.name} (ship ${item.ship_id}) -> ${item.site} spot #${item.spot} rect=${JSON.stringify(item.rect)} things=${item.things.length} kept=${kept.length} unreached=${unreached.length}`);
  }
  if (planned.empty.length) console.log('  Empty:', planned.empty);
  if (planned.waiting.length) console.log('  Waiting:', planned.waiting);

  if (dryRun) {
    console.log('Dry run: no changes written.');
  } else if (planned.landings.length) {
    const mine = (list, id) => list.filter(({ ship_id }) => ship_id === id);
    const byShip = new Map(planned.landings.map((p) => [p.ship_id, {
      ...p,
      kept: mine(planned.kept, p.ship_id),
      unreached: mine(planned.unreached, p.ship_id),
    }]));
    const record = ({ landed }) => {
      store.recordShips(time, landed.map((id) => byShip.get(id)).filter(Boolean));
    };
    const res = stage.landShips({ time, landings: planned.landings, record });
    console.log('Result:', JSON.stringify(res));
    const violations = auditEconomy({ econ: store.econ, world: stage, time, sites: ['jezero', 'korolev'] });
    console.log(`Audit: ok=${violations.length === 0} violations=${violations.length}`);
    if (violations.length) {
      console.error(JSON.stringify(violations, null, 2));
      process.exitCode = 1;
    }
  }
} finally {
  stage.close();
  store.close();
}
