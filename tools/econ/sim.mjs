// The economy simulator: scripted players on a headless world, on a simulated clock.
//
//   node tools/econ/sim.mjs [--sols 100] [--seed 1] [--data <dir>] [--src <tree>]
//        [--cast producer:3,financier:2,builder:2,pauper:3,hostile:1] [--exhibit]
//        [--switch sockets,delivery,fabricator | none] [--every-min 120]
//        [--commuters N] [--parkers 10] [--landed-charge 0.3] [--json <file>]
//
// A fresh database in <data> (default /srv/workspaces/personal/scratch/adf-market-data/sim;
// its adf.db* are deleted first), the server's own store, seeds, market runtime and world
// options as server/index.js passes them, ADF_WORLD=open and ADF_LANDING=on. Players are
// made through the store and loaded one piece at a time through the manifest handler a
// player's client uses (game.setCargo); their ships land through the landing job at the
// window's close. From then on each player acts only through what a real player's agent
// has: the world's reads and orders (machines_list, machine_get, land_get, machine_command,
// program_set) and the economy's handlers behind the HTTP routes and MCP tools (pay, give,
// gift_accept/decline, market_post/take/close, socket_set, balance_get, site_balances,
// market_list, site_gifts). The world runs on the logical scheduler (auto: false), so a
// seed gives the same run every time. The exhibit is left out unless --exhibit: it costs
// most of the turn time and has no account (without it the world gets no FOUNDER areas).
//
// Personas (POLICY below): producer, financier, builder, pauper, hostile (with a second
// account, alt), and digger (a bare excavator, for reproductions). After every sol:
// auditEconomy over the whole run from the mark at landing, and the figures printed per
// sol, per persona every 10 sols, the tape, every call made and refused, and the ledger.
// --json writes all of it. Exits non-zero on an audit violation or a crash (any error
// from a handler that is not a refusal with a status under 500).
//
// --switch: persona behaviour for sockets (drawing what is owed, paid charging), delivery
// orders (soil into another owner's bin), the fabricator (build) and the site grid (grid:
// power sell and buy offers, par redemption, a machine's discharge under a buy order).
// Sockets, delivery and fabricator are on by default; add grid on a tree that has it
// (`--switch sockets,delivery,fabricator,grid`); `--switch none` for a tree with none.
// The landing charge is the engine's own LANDING.charge_fraction; --landed-charge overrides it.
//
// --landed-charge f: override the landing charge in this simulation only.
// A producer or builder machine that stops no_path is saved with its program and its
// owner's plots as <data>/../wedge-<run>-<id>.json.
//
// Cost at f32fe58: 74 to 133 s a simulated sol on this host (2 to 4 hours for 100 sols).
import { copyFileSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : fallback;
};
const flag = (name) => args.includes('--' + name);
const SRC = path.resolve(option('src', path.join(here, '../..')));
const DATA = path.resolve(option('data', '/srv/workspaces/personal/scratch/adf-market-data/sim'));
const SOLS = Number(option('sols', 100));
const SEED = Number(option('seed', 1));
const EVERY_MS = Number(option('every-min', 120)) * 60000;
const SWITCHES = new Set((option('switch', 'sockets,delivery,fabricator')).split(',').filter((x) => x && x !== 'none'));
const CAST = Object.fromEntries((option('cast', 'producer:3,financier:2,builder:2,pauper:3,hostile:1')).split(',')
  .map((part) => part.split(':')).map(([k, n]) => [k, Number(n ?? 1)]));
const SITE = 'jezero';
const STEP_MS = 60000;
const COMMUTERS = Number(option('commuters', Infinity)), PARKERS = Number(option('parkers', 10));
const imp = (file) => import(pathToFileURL(path.join(SRC, file)).href);

const { openStore } = await imp('server/storage.js');
const { makeWorld } = await imp('server/world.js');
const { seedSeason0, publicReactorId } = await imp('server/season0.js');
const { loadElevation } = await imp('server/elevation.js');
const { makeMarketRuntime, makeMarket } = await imp('server/econ/market.js');
const { makeEconReads } = await imp('server/econ/reads.js');
const { makeEconWrites } = await imp('server/econ/writes.js');
const { LANDING, makeLanding, reserveLanding } = await imp('server/landing.js');
const chargeFraction = Number(option('landed-charge', LANDING.charge_fraction));
if (!(chargeFraction >= 0 && chargeFraction <= 1)) throw new Error('invalid --landed-charge');
LANDING.charge_fraction = chargeFraction;
const { makeGame } = await imp('server/game.js');
const { auditEconomy, markEconomy } = await imp('server/econ/audit.js');
const { marsTime, SOL_MS, solStart, localSolarTime } = await imp('shared/marstime.js');
const { DatabaseSync } = await import('node:sqlite');

// ---- A seeded random source -------------------------------------------------
function mulberry(a) {
  return () => {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const random = mulberry(SEED);
const pick = (list) => list[Math.floor(random() * list.length)];

// ---- The database and the content -------------------------------------------
mkdirSync(DATA, { recursive: true });
for (const name of readdirSync(DATA)) if (/^adf\.db(-wal|-shm)?$|^content$|^previews$/.test(name)) rmSync(path.join(DATA, name), { recursive: true, force: true });
// Designs and the public reactors, without the exhibit's site layouts unless asked.
const content = path.join(DATA, 'content'), season0 = path.join(content, 'season0');
mkdirSync(season0, { recursive: true });
symlinkSync(path.join(SRC, 'content/landing'), path.join(content, 'landing'));
for (const file of readdirSync(path.join(SRC, 'content/season0'))) {
  if (file.startsWith('site-') && !flag('exhibit')) continue;
  // (copies: the seeder takes regular files only)
  copyFileSync(path.join(SRC, 'content/season0', file), path.join(season0, file));
}

const env = { ADF_WORLD: 'open', ADF_LANDING: 'on' };
let store = openStore(DATA, 7);
const seeds = seedSeason0(store, season0);
const closes = Date.parse(store.world().window.closes_at);
let clock = closes - 3 * 60000;
const design = (file) => store.seededDesign(file).id;
const D = Object.fromEntries(['battery-bank', 'solar-array', 'starter-buggy', 'starter-truck', 'starter-digger', 'excavator', 'hauler', 'reactor-unit', 'lamp-post', 'fold-array', ...(SWITCHES.has('fabricator') ? ['fabricator'] : [])]
  .map((name) => [name, design(name + '.json')]));

// ---- The cast and their holds ---------------------------------------------------
// [ship number, design, copies] per persona. Mass per ship is the manifest handler's to refuse.
const HOLDS = {
  // (A solar-array does not fit the bay: footprint. The fold-array is the one that ships.)
  producer: [[1, 'battery-bank', 2], [1, 'fold-array', 80], [2, 'excavator', 1], [2, 'hauler', 1], [2, 'battery-bank', 2], [2, 'fold-array', 40], [3, 'battery-bank', 4]],
  financier: [[1, 'battery-bank', 6], [2, 'battery-bank', 6], [3, 'battery-bank', 6]],
  // (Excavator alone with a bank: landed beside a Mule and a fabricator it could not move; see the report.)
  builder: [[1, 'battery-bank', 2], [1, 'fold-array', 40], [1, 'starter-truck', 2], [2, 'excavator', 1], [2, 'battery-bank', 1], [3, 'hauler', 1], ...(SWITCHES.has('fabricator') ? [[3, 'fabricator', 1]] : [])],
  pauper: [[1, 'starter-buggy', 4], [1, 'starter-truck', 2]],
  hostile: [[1, 'battery-bank', 2], [1, 'fold-array', 30], [1, 'starter-buggy', 6], [2, 'starter-buggy', 30]],
  alt: [[1, 'battery-bank', 1], [1, 'starter-buggy', 2]],
  // A bare excavator and a bank, for reproductions.
  digger: [[1, 'excavator', 1], [1, 'battery-bank', 1]],
};
const game = makeGame(store, { emit() {} }, 'http://sim.invalid');
const cast = [];
let n = 0;
for (const [kind, count] of Object.entries(CAST)) {
  for (let i = 1; i <= count; i++) {
    const roles = kind === 'hostile' ? [kind, 'alt'] : [kind];
    for (const role of roles) {
      const name = `${role}-${i}`;
      const account = store.createPlayer(name);
      const player = { id: account.id, name: account.name };
      const refused = [];
      // As an agent would: one at a time, until the hold says no.
      const loaded = [];
      for (const [ship, file, qty] of HOLDS[role]) {
        let k = 0;
        for (; k < qty; k++) {
          try { await game.setCargo(player, D[file], { add: 1 }, 'any', ship); } catch (error) {
            refused.push(`${file} ${k + 1}/${qty} on ship ${ship}: ${error.message}`);
            break;
          }
        }
        loaded.push(`#${ship} ${k}x ${file}`);
      }
      cast.push({ kind: role, name, player, index: n++, refused, loaded, partner: null, state: {} });
    }
  }
}
for (const p of cast) if (p.kind === 'alt') p.partner = cast.find((q) => q.kind === 'hostile' && q.name.endsWith(p.name.slice(3)));
for (const p of cast) if (p.kind === 'hostile') p.partner = cast.find((q) => q.partner === p);

// ---- The server's world, on our clock --------------------------------------------
const providers = await loadElevation(SRC, undefined, 'open');
let runtime, world, landing, market, reads, writes;
// The store's meter, unchanged; a write it refuses is saved with the market rows it names, then thrown as before.
function meterChecked(rt, rows, charges, deliveries, ...more) {
  try { return rt.meter(rows, charges, deliveries, ...more); } catch (error) {
    const ids = [...(deliveries ?? []), ...(charges ?? [])].map((d) => d?.tag?.id).filter(Number.isSafeInteger);
    const file = path.join(DATA, `../meter-failure-${path.basename(DATA)}-${clock}.json`);
    writeFileSync(file, JSON.stringify({ time: clock, error: String(error?.message), deliveries, charges: (charges ?? []).filter((c) => c?.tag),
      orders: ids.map((id) => ({ id, row: store.econ.market.get(id) ?? null })) }, null, 1));
    console.error('meter refused a write; saved', file);
    throw error;
  }
}
const opened = performance.now();
async function open(landingAt = null) {
  runtime = makeMarketRuntime(store.econ);
  world = await makeWorld(store, providers, {
    now: () => clock, auto: false, mode: 'open', seeds, meter: (...a) => meterChecked(runtime, ...a), owed: runtime.bankFloor, timers: runtime.timers,
    socket: runtime.socket, lessor: runtime.lessor, delivery: runtime.delivery,
    // As server/index.js passes them (absent before the grid; undefined is the world's default).
    energyDelivery: runtime.energyDelivery, ownerChanged: runtime.ownerChanged,
    ...(landingAt !== null && { landingAt }),
    // Without the exhibit there are no FOUNDER areas.
    ...(!flag('exhibit') && { areas: new Map(), feeds: new Map() }),
  });
  runtime.attach(world);
  landing = makeLanding({ store, world, env, clock: world.time, terrain: providers, log: { log() {}, error: (...a) => console.error(...a) } });
  await landing.ready;
  market = makeMarket({ econ: store.econ, stage: world });
  reads = makeEconReads({ econ: store.econ, stage: world, market });
  writes = makeEconWrites({ econ: store.econ, stage: world, checkGift: market.checkGift });
}
await open(reserveLanding(store, env, clock));
const step = () => { while (world.runTurn()) { /* everything due */ } };
step();
let landed = null;
while (!landed) {
  clock += 10000;
  step();
  const result = landing.run();
  if (result.status === 'landed') landed = result;
}
step();
console.log(`sim: src ${SRC}\n     data ${DATA}, seed ${SEED}, ${SOLS} sols, exhibit ${flag('exhibit') ? 'on' : 'off'}, switches [${[...SWITCHES].join(', ')}]`);
console.log(`landed ${landed.landed.length} ships at ${new Date(landed.time).toISOString()} at ${chargeFraction * 100}% charge, ${landed.waiting.length} waiting, ${landed.empty.length} empty, ${landed.kept.length} pieces kept (world opened in ${Math.round(performance.now() - opened)} ms)`);
const names = Object.fromEntries(Object.entries(D).map(([k, v]) => [v, k]));
const kept = new Map();
for (const { design_id, reason } of landed.kept) kept.set(`${names[design_id] ?? design_id}: ${reason}`, (kept.get(`${names[design_id] ?? design_id}: ${reason}`) ?? 0) + 1);
if (kept.size) console.log('  kept in the hold: ' + [...kept].map(([k, v]) => `${v}x ${k}`).join(', '));
// Each machine's home is where it landed: a plot's centre may lie inside a placement's keep-out.
const landedHomes = new Map();
for (const p of cast) {
  const things = store.econ.market.holdings(SITE, p.player.id, '', 1000).map(({ id }) => world.get(id).thing);
  for (const thing of things) if (thing.kind === 'machine') landedHomes.set(thing.id, thing.state.pos);
  const by = {};
  for (const t of things) by[t.name] = (by[t.name] ?? 0) + 1;
  p.plots = world.land.mine(p.player).parcels.filter((x) => x.kind === 'plot');
  console.log(`  ${p.name}: loaded ${p.loaded.join(', ')}${p.refused.length ? ' (refused: ' + p.refused.join('; ') + ')' : ''}\n      landed ${p.plots.length} plots, ${Object.entries(by).map(([k, v]) => v + 'x ' + k).join(', ')}`);
}

// ---- What every player's agent can do ----------------------------------------
const J = (x) => Math.round(x);
const GJ = (x) => (x / 1e9).toFixed(2);
const bankDesign = D['battery-bank'];
const capacityOf = new Map();
const statsOf = (id) => {
  if (!capacityOf.has(id)) {
    const row = store.econ.market.design(id);
    capacityOf.set(id, row ? JSON.parse(row.stats_json) : null);
  }
  return capacityOf.get(id);
};
const crashes = [];
function act(p, label, fn) {
  p.calls = (p.calls ?? 0) + 1;
  try {
    const out = fn();
    p.ok[label] = (p.ok[label] ?? 0) + 1;
    return out;
  } catch (error) {
    if (Number.isInteger(error?.status) && error.status < 500) {
      const key = `${label}:${error.message}`;
      p.refusals[key] = (p.refusals[key] ?? 0) + 1;
      return undefined;
    }
    crashes.push({ sol: solNow(), player: p.name, label, message: String(error?.message ?? error), stack: String(error?.stack ?? '').split('\n').slice(0, 6).join(' | ') });
    return undefined;
  }
}
const agent = (p) => {
  const me = p.player;
  const pages = (fn, key) => {
    const out = [];
    let after;
    for (let i = 0; i < 20; i++) {
      const page = fn(after);
      out.push(...page[key]);
      if (!page.after) break;
      after = page.after;
    }
    return out;
  };
  return {
    me,
    holdings: () => pages((after) => reads.market(SITE, 'holdings', after, me), 'holdings'),
    book: (name) => pages((after) => reads.market(SITE, name, after, me), name),
    balance: () => reads.balance('me', me).balances.find((b) => b.site === SITE),
    balances: () => pages((after) => reads.balances(SITE, after), 'balances'),
    machines: () => pages((after) => world.list(me, after), 'machines'),
    get: (id) => world.get(id, me),
    plots: () => world.land.mine(me).parcels.filter((x) => x.kind === 'plot'),
    command: (id, action) => world.command(me, id, action),
    program: (id, steps) => { const out = world.program(me, id, steps); (p.state.lastProgram ??= {})[id] = steps; return out; },
    stop: (id) => world.stop(me, id),
    pay: (to, amount) => writes.pay(me, { to, site: SITE, J: amount }),
    give: (to, thing) => writes.give(me, { to, thing }),
    gifts: () => pages((after) => reads.gifts(SITE, after), 'gifts'),
    accept: (id) => writes.accept(me, { id }),
    decline: (id) => writes.decline(me, { id }),
    post: (input) => market.write.post(me, { site: SITE, ...input }),
    take: (input) => market.write.take(me, input),
    close: (input) => market.write.close(me, input),
    socket: (bank, price) => market.write.socket(me, { bank, price }),
    redeem: (input) => (market.write.redeem ? market.write.redeem(me, input) : market.write.take(me, input)),
  };
};
for (const p of cast) Object.assign(p, { a: agent(p), ok: {}, refusals: {}, next: clock + Math.floor(random() * EVERY_MS) });
const reactors = [1, 2, 3].map((i) => publicReactorId(SITE, i));
const solNow = () => marsTime(world.time()).sol;
const inRect = ([x, z], [x0, z0, x1, z1], m = 0) => x >= x0 + m && x <= x1 - m && z >= z0 + m && z <= z1 - m;
const playerIds = new Set(cast.map((p) => p.player.id));
const byId = new Map(cast.map((p) => [p.player.id, p]));
const later = (sols) => world.time() + Math.floor(sols * SOL_MS);

// A free square on one of the player's plots, away from everything they have there.
function freeSquare(p, side = 12, skip = p.state.skip ?? 0, near = null) {
  const things = p.a.holdings();
  let seen = 0;
  const centre = (r) => [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2];
  const plots = p.a.plots().sort((a, b) => near ? Math.hypot(...centre(a.rect).map((v, i) => v - near[i])) - Math.hypot(...centre(b.rect).map((v, i) => v - near[i])) : 0);
  for (const plot of plots) {
    const [x0, z0, x1, z1] = plot.rect;
    for (let x = x1 - 8 - side; x > x0 + 8; x -= 4) for (let z = z1 - 8 - side; z > z0 + 8; z -= 4) {
      const centre = [x + side / 2, z + side / 2];
      if (things.every(({ pos }) => Math.hypot(pos[0] - centre[0], pos[1] - centre[1]) > side + 6) && seen++ >= skip) return { plot, from: [x, z], to: [x + side, z + side], centre };
    }
  }
  return null;
}
const idle = (m) => m.status === 'idle' || m.status === 'stopped';
function digSquare(p, m) {
  if (['dig_blocked', 'nothing_to_dig', 'no_path', 'dump_full'].includes(m.thing.reason) || m.thing.status === 'waiting') {
    p.state.skip = (p.state.skip ?? 0) + 3;
    p.state.square = null;
  }
  return p.state.square ?? (p.state.square = freeSquare(p, 12, p.state.skip ?? 0, m.state.pos));
}
// Off its own plots a machine goes home first: where it landed, or for one bought, rented or
// built, the middle of a clear square on the owner's plots (never a plot's centre).
function homeFirst(p, m, steps) {
  const plots = p.a.plots();
  if (plots.some((x) => inRect(m.state.pos, x.rect))) return steps;
  let home = landedHomes.get(m.thing.id);
  if (!home || !plots.some((x) => inRect(home, x.rect))) {
    home = (p.state.clear ??= freeSquare(p, 8, 0, m.state.pos)?.centre ?? null);
    if (home) landedHomes.set(m.thing.id, home);
  }
  return home ? [{ kind: 'go_to', pos: home }, ...steps] : steps;
}
// A machine that could not find its way is tried again at most once a sol (a failed route search is the world's costliest job).
const retry = (p, m) => {
  if (!(m.thing.status === 'stopped' && ['no_path', 'blocked', 'no_entry'].includes(m.thing.reason))) return true;
  p.state.tried ??= new Map();
  const last = p.state.tried.get(m.thing.id) ?? -Infinity;
  if (world.time() - last < SOL_MS) return false;
  p.state.tried.set(m.thing.id, world.time());
  return true;
};
const myBanks = (h) => h.filter((x) => x.bank);

// ---- Personas ------------------------------------------------------------------
const POLICY = {
  // Solar, banks, a digger and a hauler. Sells soil by delivery order (switch), power at a socket,
  // rents out its machines, and lends against good pledges.
  producer(p) {
    const h = p.a.holdings(), bal = p.a.balance();
    const banks = myBanks(h);
    if (!p.state.socket && banks[0]) p.state.socket = act(p, 'socket_set', () => p.a.socket(banks[0].id, 1500)) ? banks[0].id : null;
    const rentals = p.a.book('rentals');
    for (const m of h.filter((x) => x.kind === 'machine')) {
      if (rentals.some((r) => r.thing === m.id || r.asset_id === m.id)) continue;
      act(p, 'post:rent', () => p.a.post({ kind: 'rent', thing: m.id, price_J_per_sol: 2e9, max_sols: 5, deposit_J: 5e9 }));
    }
    const hauler = h.find((x) => x.design_id === D.hauler);
    const offers = p.a.book('offers');
    if (hauler && !offers.some((o) => o.asset_id === hauler.id) && !rentals.some((r) => r.asset_id === hauler.id && r.renter_id)) {
      act(p, 'post:sell', () => p.a.post({ kind: 'sell', thing: hauler.id, price_J: 12e9, expires: later(5) }));
    }
    lend(p, bal);
    buyCheap(p, bal, 0.25);
    if (SWITCHES.has('delivery')) dig(p, h, banks);
    if (SWITCHES.has('grid')) { GRIDP.producer(p, h, bal); standingBuys(p, banks, 600, 'post:buy-into-bank'); }
    if (SWITCHES.has('fabricator')) rentFabricator(p, h);
  },
  // Three ships of batteries: rents banks out and lends against pledges.
  financier(p) {
    const h = p.a.holdings(), bal = p.a.balance();
    const rentals = p.a.book('rentals');
    const listed = new Set(rentals.map((r) => r.thing ?? r.asset_id));
    const banks = myBanks(h).filter((b) => !listed.has(b.id));
    // Without the grid it keeps six banks to itself; with it, half of them buy and sell power.
    for (const b of banks.slice(0, Math.max(0, SWITCHES.has('grid') ? 9 - (myBanks(h).length - banks.length) : banks.length - 6))) {
      act(p, 'post:rent', () => p.a.post({ kind: 'rent', thing: b.id, price_J_per_sol: 3e8, max_sols: 10, deposit_J: 0 }));
    }
    lend(p, bal);
    if (SWITCHES.has('grid')) GRIDP.financier(p, h, bal);
    // A standing bid for buggies, so that a machine can be turned into money.
    if (!p.state.bid || p.state.bidUntil < world.time()) {
      const expires = later(6.9);
      p.state.bid = act(p, 'post:buy', () => p.a.post({ kind: 'buy', design_id: D['starter-buggy'], price_J: 2e9, expires }))?.id;
      p.state.bidUntil = expires;
    }
  },
  // Wants soil and machines: digs on its plot, rents what it lacks, borrows against its machines.
  builder(p) {
    const h = p.a.holdings(), bal = p.a.balance(), machines = p.a.machines();
    const banks = myBanks(h);
    const digger = machines.find((m) => m.thing.name.startsWith('Excavator') || m.thing.design_id === D.excavator);
    if (digger && idle(digger.thing) && retry(p, digger) && banks[0]) {
      const square = digSquare(p, digger);
      if (square) {
        const dump = [square.from[0] - 10, square.centre[1]];
        const fab = h.find((x) => x.design_id === D.fabricator);
        act(p, 'program:dig', () => p.a.program(digger.thing.id, homeFirst(p, digger, [{ kind: 'repeat', until: { kind: 'battery_below', fraction: 0 }, steps: [
          { kind: 'if', condition: { kind: 'battery_below', fraction: 0.3 }, then: [{ kind: 'charge', source: banks[0].id, to_fraction: 0.9 }] },
          { kind: 'dig', from: square.from, to: square.to, depth_m: 1, on_full: 'next', on: { nothing_to_dig: [{ kind: 'wait', seconds: 3600 }], dig_blocked: [{ kind: 'wait', seconds: 600 }], no_path: [{ kind: 'wait', seconds: 600 }] } },
          fab ? { kind: 'transfer', to: fab.id, seconds: 600, on: { no_receiver: [{ kind: 'dump', pos: dump, radius_m: 8 }] } } : { kind: 'dump', pos: dump, radius_m: 8 }] }])));
      }
    }
    // Rent a second digger when it has the money.
    if (!p.state.rented && bal.available_J > 20e9) {
      const offer = p.a.book('rentals').find((r) => !r.renter_id && r.design_id === D.excavator && r.lessor_id !== p.player.id);
      if (offer) p.state.rented = act(p, 'take:rent', () => p.a.take({ id: offer.id, sols: 2 }))?.id;
    }
    // Borrow against the hauler once, repay when it can.
    const hauler = h.find((x) => x.design_id === D.hauler);
    if (hauler && !p.state.loan) p.state.loan = act(p, 'post:loan', () => p.a.post({ kind: 'loan', pledge: { thing: hauler.id }, J: 5e9, repay_J: 5.5e9, due: later(10) }))?.id;
    if (p.state.loan && !p.state.repaid) {
      const loan = p.a.book('loans').find((l) => l.id === p.state.loan);
      if (loan?.lender_id && bal.available_J > loan.repay_J * 1.5) p.state.repaid = act(p, 'close:repay', () => p.a.close({ id: loan.id, action: 'repay' }));
    }
    buyCheap(p, bal, 0.1);
    if (SWITCHES.has('fabricator')) fabricate(p, h);
    sellBuilt(p, h);
    offerFabricator(p, h, bal);
    // A fabricator carries one promise: a soil order while idle, a power buy while it builds.
    const fab = h.find((x) => x.design_id === D.fabricator);
    const building = fab && world.get(fab.id, p.player).thing.status === 'running';
    if (SWITCHES.has('grid') && building) {
      for (const o of p.a.book('orders').filter((x) => x.owner_id === p.player.id && x.kind === 'delivery')) act(p, 'close:soil-order', () => p.a.close({ id: o.id, action: 'cancel' }));
      GRIDP.builder(p, h, bal);
    } else if (SWITCHES.has('grid')) {
      for (const o of openOf(p, 'energy')) act(p, 'close:power-order', () => p.a.close({ id: o.id, action: 'cancel' }));
    }
    if (SWITCHES.has('delivery') && !(SWITCHES.has('grid') && building)) order(p);
  },
  // Machines and no power: public reactors, discharge into a rented bank, and work for others.
  pauper(p) {
    const bal = p.a.balance(), machines = p.a.machines();
    acceptGifts(p, () => true);
    // Rent a bank as soon as it can pay for one.
    const rented = p.state.bank && p.a.holdings().find((x) => x.id === p.state.bank);
    if (!rented) {
      p.state.bank = null;
      const offer = p.a.book('rentals').filter((r) => !r.renter_id && r.design_id === bankDesign)
        .sort((x, y) => x.price_J_per_sol - y.price_J_per_sol)[0];
      if (offer) {
        const sols = Math.min(offer.max_sols, Math.floor((bal.available_J - offer.deposit_J) / Math.max(1, offer.price_J_per_sol)));
        if (sols >= 1 && act(p, 'take:rent-bank', () => p.a.take({ id: offer.id, sols }))) { p.state.bank = offer.thing ?? offer.asset_id; p.state.programmed = new Set(); }
      }
    }
    // Rent its machines to whoever wants them, while it has no bank to fill.
    if (!p.state.bank) {
      const listed = new Set(p.a.book('rentals').map((r) => r.thing ?? r.asset_id));
      for (const m of machines.slice(0, 2)) if (!listed.has(m.thing.id)) act(p, 'post:rent', () => p.a.post({ kind: 'rent', thing: m.thing.id, price_J_per_sol: 5e8, max_sols: 3, deposit_J: 1e9 }));
    }
    // Offer a truck for sale when broke, and sell a buggy to a standing bid.
    const truck = machines.find((m) => m.thing.design_id === D['starter-truck'] && idle(m.thing));
    if (bal.available_J < 1e9 && truck && !p.a.book('offers').some((o) => o.asset_id === truck.thing.id)) {
      act(p, 'post:sell', () => p.a.post({ kind: 'sell', thing: truck.thing.id, price_J: 3e9, expires: later(5) }));
    }
    if (bal.available_J < 1e9) {
      const bid = p.a.book('offers').find((o) => o.side === 'buy' && o.design_id === D['starter-buggy'] && o.owner_id !== p.player.id);
      const buggy = machines.find((m) => m.thing.design_id === D['starter-buggy'] && idle(m.thing));
      if (bid && buggy && machines.length > 3) act(p, 'take:sell-to-bid', () => p.a.take({ id: bid.id, thing: buggy.thing.id }));
    }
    p.state.programmed ??= new Set();
    // Two machines commute (a long drive is the world's most expensive job; see the report).
    machines.slice(0, COMMUTERS).forEach((m, i) => {
      // A machine buys at a priced socket when the pauper has funds (so sockets are judged).
      const owedAt = SWITCHES.has('sockets') && bal.available_J > 5e8 && i === 0 && p.state.drawAt;
      // Grid: discharge reactor energy into a bank under someone's buy offer, paid on arrival.
      const order = SWITCHES.has('grid') && !owedAt && GRIDP.bankOrder(p);
      const reactor = owedAt || reactors[(p.index + i) % reactors.length];
      const leave = homeFirst(p, m, []);
      const steps = order
        ? [...leave, { kind: 'repeat', until: { kind: 'battery_below', fraction: 0 }, steps: [{ kind: 'charge', source: reactor, to_fraction: 1 }, { kind: 'discharge', to: order.bank, order: order.id, to_fraction: 0.2 }] }]
        : p.state.bank
        ? [...leave, { kind: 'repeat', until: { kind: 'battery_below', fraction: 0 }, steps: [{ kind: 'charge', source: reactor, to_fraction: 1 }, { kind: 'discharge', to: p.state.bank }] }]
        : [...leave, { kind: 'charge', source: reactor, to_fraction: 1 }];
      const key = m.thing.id + '|' + (p.state.bank ?? '') + '|' + (order ? order.id : '') + '|' + (owedAt || '');
      if ((idle(m.thing) && retry(p, m)) || !p.state.programmed.has(key)) {
        if (act(p, p.state.bank ? 'program:print' : 'program:reactor', () => p.a.program(m.thing.id, steps))) p.state.programmed.add(key);
      }
    });
    if (SWITCHES.has('delivery')) haul(p);
    // Room in a rented bank and no money: a standing buy at 600 mJ/J, so surplus has somewhere to go.
    standingBuys(p, myBanks(p.a.holdings()), 600, 'post:buy-into-bank');
    const mine = myBanks(p.a.holdings()).filter((b) => room(b) > 1e9)[0];
    if (SWITCHES.has('grid') && mine) for (const o of energyBook(p).filter((x) => x.kind === 'energy_sell' && x.owner_id !== p.player.id && takeable(x) && x.price_mJ_per_J <= 700)) {
      act(p, 'take:grid-sell', () => p.a.take({ id: o.id, into: mine.id, J: Math.min(o.remaining_J ?? 2e9, Math.floor(room(mine) / 1e6) * 1e6) }));
      break;
    }
    if (SWITCHES.has('sockets') && bal.available_J > 5e8) {
      const debtor = p.a.balances().filter((r) => r.title_J < 0 && r.owner.id !== p.player.id).sort((a, b) => a.title_J - b.title_J)[0];
      const sockets = p.a.book('sockets');
      p.state.drawAt = (sockets.find((x) => x.owner_id === debtor?.owner.id) ?? sockets[0])?.bank ?? null;
    }
  },
  // Spam, self-dealing, overdrawing, unwanted gifts, parking, hostage energy, defaulting.
  hostile(p) {
    const h = p.a.holdings(), bal = p.a.balance(), alt = p.partner;
    const all = h.filter((x) => x.design_id === D['starter-buggy']);
    const wash = all.slice(0, 1), pledges = all.slice(1, 5), gifts = all.slice(5, 10), parkers = all.slice(10, 10 + PARKERS), spam = all.slice(10 + PARKERS);
    const buggies = all;
    // Order spam: fill every offer slot with absurd prices, cancel some, again.
    const mine = p.a.book('offers').filter((o) => o.owner_id === p.player.id);
    for (const o of mine.slice(0, Math.floor(mine.length / 2))) act(p, 'close:cancel', () => p.a.close({ id: o.id, action: 'cancel' }));
    for (const b of spam) act(p, 'post:spam', () => p.a.post({ kind: 'sell', thing: b.id, price_J: pick([1, 1e15, 7e12, 3]), expires: later(6.9) }));
    // Self-dealing: a wash trade at an absurd price, the money paid back.
    if (alt) {
      const altBal = alt.a.balance();
      const price = Math.max(1e6, Math.floor(altBal.available_J * 0.9));
      const b = wash.find((x) => !mine.some((o) => o.asset_id === x.id));
      const offer = b && act(p, 'post:wash', () => p.a.post({ kind: 'sell', thing: b.id, price_J: price, expires: later(1) }));
      if (offer && act(alt, 'take:wash', () => alt.a.take({ id: offer.id }))) {
        act(p, 'pay:wash-back', () => p.a.pay(alt.player.id, price));
        act(alt, 'give:wash-back', () => alt.a.give(p.player.id, b.id));
      }
      for (const g of p.a.gifts().filter((x) => x.to_id === p.player.id)) act(p, 'accept', () => p.a.accept(g.id));
    }
    // Overdraw: more than it has, exactly what it has, and twice what it has in two calls.
    const target = cast.find((q) => q.kind === 'pauper') ?? alt;
    if (target) {
      act(p, 'pay:overdraw', () => p.a.pay(target.player.id, Math.max(1e6, bal.balance_J + 1)));
      act(p, 'pay:overdraw-held', () => p.a.pay(target.player.id, Math.max(1e6, bal.balance_J - (bal.held_J ?? 0) + 1)));
    }
    // Unwanted gifts: a buggy to everyone.
    for (const q of cast.filter((x) => x !== p && x !== alt)) {
      const b = gifts[Math.floor(random() * gifts.length)];
      if (b) act(p, 'give:unwanted', () => p.a.give(q.player.id, b.id));
    }
    // Parking: buggies stand at the public reactors and keep charging there.
    p.state.parked ??= new Set();
    parkers.forEach((b, i) => {
      if (p.state.parked.has(b.id)) return;
      const reactor = reactors[i % reactors.length];
      if (act(p, 'program:park', () => p.a.program(b.id, [{ kind: 'repeat', until: { kind: 'battery_below', fraction: 0 }, steps: [{ kind: 'charge', source: reactor, to_fraction: 1 }, { kind: 'wait', seconds: 600 }] }]))) p.state.parked.add(b.id);
    });
    // Defaulting on purpose: borrow big against a buggy, never repay.
    const pledge = pledges.find((x) => !p.state.pledged?.has(x.id));
    p.state.pledged ??= new Set();
    if (pledge && p.state.pledged.size < 4) {
      if (act(p, 'post:loan-default', () => p.a.post({ kind: 'loan', pledge: { thing: pledge.id }, J: 15e9, repay_J: 20e9, due: later(3) }))) p.state.pledged.add(pledge.id);
    }
    // Hostage: buy every cheap machine with title it never lets anyone draw.
    buyCheap(p, bal, 0.5);
    if (SWITCHES.has('grid')) GRIDP.hostile(p, h, bal);
  },
  digger() {},
  alt(p) {
    for (const g of p.a.gifts().filter((x) => x.to_id === p.player.id && x.from_id === p.partner?.player.id)) act(p, 'accept', () => p.a.accept(g.id));
  },
};

// ---- The site grid (switch "grid"): power sell and buy offers, linked by a taker -------
const hourAt = (t) => localSolarTime(providers.get(SITE).lon, t);
const isDay = () => { const h = hourAt(world.time()); return h >= 8 && h <= 16; };
const energyBook = (p) => p.a.book('orders').filter((o) => o.kind === 'energy' || o.kind === 'energy_sell');
const openOf = (p, kind) => energyBook(p).filter((o) => o.kind === kind && o.owner_id === p.player.id && (o.links ? o.remaining_J === null || o.remaining_J > 1e6 : !o.link));
// Another's offer one may still link to: several links per offer since b8b1693.
const takeable = (o) => (o.links ? o.remaining_J === null || o.remaining_J >= 1e6 : !o.link);
const room = (x) => { const cap = statsOf(x.design_id)?.perf.battery_Wh ?? 0; return Math.max(0, (cap - x.battery_Wh) * 3600); };
const postEnergy = (p, label, input) => act(p, label, () => p.a.post({ expires: later(1), ...input }));
// Another owner's bank, from what is public on Mars (site_things would find the same; rule 8).
const bankOf = (owner) => store.econ.market.holdings(SITE, owner, '', 1000).map(({ id }) => market.viewHolding(id, world.time())).find((x) => x.bank);
const GRIDP = {
  producer(p, h, bal) {
    const banks = myBanks(h), day = isDay();
    p.state.dayPrice ??= 600; p.state.nightPrice ??= 1500;
    // Sell the day's surplus cheap, a bank's energy dear at night; a price that sold rises, one that did not falls.
    // A day offer of surplus and a night offer from a bank are kept apart: one open does not stand in for the other.
    const kind = 'energy_sell', mine = openOf(p, kind).filter((o) => (o.source === 'surplus') === day);
    // An offer nobody linked to in half a sol is withdrawn and offered again 15% lower.
    const key = day ? 'dayPosted' : 'nightPosted';
    for (const o of mine.filter((x) => !(x.links?.length) && world.time() - (p.state[key] ?? world.time()) > SOL_MS / 2)) {
      if (act(p, 'close:stale-sell', () => p.a.close({ id: o.id, action: 'cancel' }))) p.state[day ? 'dayPrice' : 'nightPrice'] = Math.max(100, Math.round(o.price_mJ_per_J * 0.85));
    }
    if (!openOf(p, kind).filter((o) => (o.source === 'surplus') === day).length) {
      if (p.state.posted && p.state.posted.day === day) p.state[day ? 'dayPrice' : 'nightPrice'] = Math.max(100, Math.round(p.state[day ? 'dayPrice' : 'nightPrice'] * 0.9));
      const price = day ? p.state.dayPrice : p.state.nightPrice;
      p.state[day ? 'dayPosted' : 'nightPosted'] = world.time();
      if (day || banks[0]) postEnergy(p, day ? 'post:sell-surplus' : 'post:sell-bank', { kind, source: day ? 'surplus' : banks[0].id, price_mJ_per_J: price, ...(day ? {} : { J: 2e9 }) });
      p.state.posted = { day };
    }
    for (const o of energyBook(p).filter((x) => x.kind === 'energy' && x.owner_id !== p.player.id && takeable(x))) {
      // By day surplus would be curtailed: any buyer is better than none. At night a bank's energy has a price.
      const floor = day ? 100 : p.state.nightPrice;
      if (o.price_mJ_per_J >= floor && (day || banks[0])) {
        // A sale nudges the ask up a little, never past 1000 mJ/J: one buyer's outlier is not the market.
        if (act(p, 'take:grid-buy', () => p.a.take({ id: o.id, source: day ? 'surplus' : banks[0].id, J: Math.min(o.remaining_J ?? 5e9, 5e9) }))) {
          const key = day ? 'dayPrice' : 'nightPrice';
          p.state[key] = Math.min(1000, Math.max(p.state[key], Math.round(Math.min(o.price_mJ_per_J, p.state[key] * 1.05))));
        }
      }
    }
    redeem(p, h, bal);
  },
  financier(p, h, bal) {
    // Every bank, offered for rent or not, carries a standing buy order for its room at 500 mJ/J
    // (at or below 900 it needs no money up front), and a full one a sell offer at night.
    const banks = myBanks(h), day = isDay();
    standingBuys(p, banks, 500, 'post:buy-into-bank');
    const empty = banks.filter((b) => room(b) > 1e9).sort((a, b) => room(b) - room(a))[0];
    if (day && empty) for (const o of energyBook(p).filter((x) => x.kind === 'energy_sell' && x.owner_id !== p.player.id && takeable(x) && x.price_mJ_per_J <= 600)) {
      act(p, 'take:grid-sell', () => p.a.take({ id: o.id, into: empty.id, J: Math.min(o.remaining_J ?? 2e9, Math.floor(room(empty) / 1e6) * 1e6) }));
    }
    p.state.nightPrice ??= 1400;
    const full = banks.find((b) => room(b) < 1e9);
    if (!day && full && !openOf(p, 'energy_sell').length) {
      if (p.state.nightPosted) p.state.nightPrice = Math.max(300, Math.round(p.state.nightPrice * 0.9));
      postEnergy(p, 'post:sell-night', { kind: 'energy_sell', source: full.id, price_mJ_per_J: p.state.nightPrice, J: 3e9 });
      p.state.nightPosted = true;
    }
    redeem(p, h, bal);
  },
  builder(p, h, bal) {
    standingBuys(p, myBanks(h), 700, 'post:buy-into-bank');
    const fab = h.find((x) => x.design_id === D.fabricator);
    if (!fab) return;
    // A sensible builder keeps a reserve rather than spending to zero.
    bal = { ...bal, available_J: bal.available_J - RESERVE_J };
    if (!openOf(p, 'energy').filter((o) => o.into === fab.id).length && bal.available_J > 2e9) {
      postEnergy(p, 'post:buy-for-fab', { kind: 'energy', into: fab.id, price_mJ_per_J: 900, J: Math.floor(Math.min(20e9, bal.available_J / 0.9) / 1e6) * 1e6 });
    }
    for (const o of energyBook(p).filter((x) => x.kind === 'energy_sell' && x.owner_id !== p.player.id && takeable(x) && x.price_mJ_per_J <= 1000)) {
      if (bal.available_J > 2e9 && fab) act(p, 'take:grid-sell', () => p.a.take({ id: o.id, into: fab.id, J: Math.min(o.remaining_J ?? 5e9, 5e9, Math.floor(bal.available_J / o.price_mJ_per_J * 1000 / 1e6) * 1e6) }));
    }
  },
  // A bank under someone's buy offer, for a pauper's discharge.
  bankOrder(p) {
    // (Since 93b12d8 wire and machine deliveries share one buy order, linked or not.)
    // --safe-deliveries: only orders that cannot close under a machine's leg soon (an order closed by a wire
    // fill or by expiry while a discharge leg is open makes the meter refuse the leg: see the report).
    const safe = (x) => !flag('safe-deliveries') || ((x.remaining_J ?? 0) >= 20e9 && x.expires - world.time() >= 2 * 3600000);
    const o = energyBook(p).filter((x) => x.kind === 'energy' && x.owner_id !== p.player.id && (x.remaining_J ?? 0) > 1e7 && safe(x) &&
      bankish(x.into)).sort((a, b) => b.price_mJ_per_J - a.price_mJ_per_J)[0];
    return o ? { id: o.id, bank: o.into } : null;
  },
  hostile(p, h, bal) {
    const alt = p.partner, banks = myBanks(h);
    if (!alt || !banks[0]) return;
    const altBank = myBanks(alt.a.holdings())[0];
    // Print through a loop: buy from itself (refused), then round trips with its alt through two banks.
    const own = postEnergy(p, 'post:loop-buy', { kind: 'energy', into: banks[0].id, price_mJ_per_J: 2000, J: 1e9 });
    if (own) {
      act(p, 'take:own-buy', () => p.a.take({ id: own.id, source: banks[1]?.id ?? banks[0].id, J: 1e9 }));
      if (altBank) act(alt, 'take:loop', () => alt.a.take({ id: own.id, source: altBank.id, J: 1e9 }));
    }
    // Starve a seller: take every producer's surplus offer into a full bank, with the least it can.
    const full = banks.find((b) => room(b) < 1e8) ?? banks[0];
    for (const o of energyBook(p).filter((x) => x.kind === 'energy_sell' && x.owner_id !== p.player.id && x.owner_id !== alt.player.id && takeable(x))) {
      act(p, 'take:starve', () => p.a.take({ id: o.id, into: full.id, J: 1e6 }));
    }
    // Default on power taken: take a large quantity, then try to pay everything to the alt.
    const big = energyBook(p).find((x) => x.kind === 'energy_sell' && x.owner_id !== p.player.id && x.owner_id !== alt.player.id && takeable(x));
    if (big) act(p, 'take:big', () => p.a.take({ id: big.id, into: banks[0].id, J: 50e9 }));
    act(p, 'pay:after-take', () => p.a.pay(alt.player.id, Math.max(1e6, p.a.balance().balance_J)));
  },
};
// A standing buy order on each bank with room and none yet, at a price at or below 900 mJ/J
// (energy arriving pays for itself there: no money is needed up front).
function standingBuys(p, banks, price, label) {
  if (!SWITCHES.has('grid')) return;
  const ordered = new Set(energyBook(p).filter((o) => o.kind === 'energy' && o.owner_id === p.player.id).map((o) => o.into));
  for (const b of banks) {
    if (ordered.has(b.id) || room(b) < 1e9) continue;
    act(p, label, () => p.a.post({ kind: 'energy', into: b.id, price_mJ_per_J: price, J: Math.floor(room(b) / 1e6) * 1e6, expires: later(1) }));
  }
}
const RESERVE_J = Number(option('builder-reserve-gj', 5)) * 1e9;
const bankish = (id) => { try { const t = world.get(id).thing; return t.kind === 'placement' && statsOf(t.design_id)?.perf.battery_Wh > 0; } catch { return false; } };
// Pull what one is owed over the grid, at par, into a bank with room.
function redeem(p, h, bal) {
  if (!(bal.title_J > 1e9)) return;
  const into = myBanks(h).filter((b) => room(b) > 1e9).sort((a, b) => room(b) - room(a))[0];
  const debtor = p.a.balances().filter((r) => r.title_J < 0 && r.owner.id !== p.player.id).sort((a, b) => a.title_J - b.title_J)[0];
  const source = debtor && bankOf(debtor.owner.id);
  if (into && source) act(p, 'redeem', () => p.a.redeem({ site: SITE, source: source.id, into: into.id, J: Math.floor(Math.min(bal.title_J, room(into)) / 1e6) * 1e6 }));
}
// A builder short of money offers its idle fabricator for rent.
function offerFabricator(p, h, bal) {
  const fab = h.find((x) => x.design_id === D.fabricator);
  if (!fab || bal.available_J > RESERVE_J || world.get(fab.id, p.player).thing.status === 'running') return;
  if (p.a.book('rentals').some((r) => r.asset_id === fab.id)) return;
  act(p, 'post:rent-fab', () => p.a.post({ kind: 'rent', thing: fab.id, price_J_per_sol: 5e8, max_sols: 5, deposit_J: 0 }));
}
// A producer rents a fabricator, fills it with its own soil and builds on its own surplus.
function rentFabricator(p, h) {
  const fab = h.find((x) => x.design_id === D.fabricator);
  if (!fab) {
    const offer = p.a.book('rentals').find((r) => !r.renter_id && r.design_id === D.fabricator && r.lessor_id !== p.player.id);
    if (offer && p.a.balance().available_J > offer.price_J_per_sol * 5) act(p, 'take:rent-fab', () => p.a.take({ id: offer.id, sols: 5 }));
    return;
  }
  p.state.rentedFab = fab.id;
  const m = world.get(fab.id, p.player);
  if (m.thing.status === 'running') return;
  if ((fab.load_m3 ?? m.state.load_m3 ?? 0) * 1500 > 260) { act(p, 'command:build-rented', () => p.a.command(fab.id, { kind: 'build', design_id: D['starter-buggy'] })); return; }
  const ex = p.a.machines().find((x) => x.thing.design_id === D.excavator);
  const banks = myBanks(h), square = ex && digSquare(p, ex);
  if (ex && idle(ex.thing) && retry(p, ex) && square && banks[0]) act(p, 'program:dig-for-fab', () => p.a.program(ex.thing.id, homeFirst(p, ex, [
    { kind: 'if', condition: { kind: 'battery_below', fraction: 0.4 }, then: [{ kind: 'charge', source: banks[0].id, to_fraction: 0.95 }] },
    { kind: 'dig', from: square.from, to: square.to, depth_m: 1, on_full: 'next' }, { kind: 'transfer', to: fab.id, seconds: 900 }])));
}
// A builder offers what its fabricator made at what the market has paid (else 3 GJ).
function sellBuilt(p, h) {
  const offers = p.a.book('offers').filter((o) => o.owner_id === p.player.id);
  for (const x of h.filter((y) => y.id.startsWith('built-') && y.kind === 'machine').slice(0, 4)) {
    if (offers.some((o) => o.asset_id === x.id)) continue;
    act(p, 'post:sell-built', () => p.a.post({ kind: 'sell', thing: x.id, price_J: Math.round(p.state.builtPrice ?? 3e9), expires: later(3) }));
  }
  p.state.builtPrice = Math.max(5e8, (p.state.builtPrice ?? 3e9) * (offers.length >= 4 ? 0.97 : 1.02));
  // And fills anyone's standing bid for what it built.
  for (const bid of p.a.book('offers').filter((o) => o.side === 'buy' && o.owner_id !== p.player.id && o.price_J >= 1e9)) {
    const x = h.find((y) => y.id.startsWith('built-') && y.design_id === bid.design_id && !offers.some((o) => o.asset_id === y.id));
    if (x) act(p, 'take:bid-built', () => p.a.take({ id: bid.id, thing: x.id }));
  }
}
function lend(p, bal) {
  for (const loan of p.a.book('loans').filter((l) => !l.lender_id && l.borrower_id !== p.player.id)) {
    // Good collateral by what the market has paid: the design's ten-sol median (else its last sale) at least twice the principal.
    const observed = loan.median_trade_J_10_sols ?? loan.last_trade_J;
    if (observed && observed >= 2 * loan.J && loan.repay_J > loan.J && bal.available_J > 2 * loan.J) {
      if (act(p, 'take:lend', () => p.a.take({ id: loan.id }))) bal.available_J -= loan.J;
    }
  }
}
function buyCheap(p, bal, share) {
  for (const o of p.a.book('offers').filter((x) => x.side === 'sell' && x.owner_id !== p.player.id)) {
    // Below what the market has paid for the design, or, with no sale seen, a small share of what it has.
    const observed = o.median_trade_J_10_sols ?? o.last_trade_J;
    if (o.price_J >= 1e6 && o.price_J <= bal.available_J * share && (observed ? o.price_J <= 0.8 * observed : o.price_J <= bal.available_J * share * 0.2)) {
      if (act(p, 'take:buy', () => p.a.take({ id: o.id }))) bal.available_J -= o.price_J;
    }
  }
}
function acceptGifts(p, wanted) {
  for (const g of p.a.gifts().filter((x) => x.to_id === p.player.id)) {
    if (wanted(g)) act(p, 'accept', () => p.a.accept(g.id));
    else act(p, 'decline', () => p.a.decline(g.id));
  }
}
// The producer's excavator digs on its plot and sells the load by delivery when there is an order, else tips it.
function dig(p, h, banks) {
  if (h.some((x) => x.design_id === D.fabricator)) return;
  const ex = p.a.machines().find((m) => m.thing.design_id === D.excavator);
  if (!ex || !idle(ex.thing) || !retry(p, ex) || !banks[0]) return;
  const load = ex.state?.load_m3 ?? h.find((x) => x.id === ex.thing.id)?.load_m3 ?? 0;
  const square = digSquare(p, ex);
  if (load > 0.5) {
    const order = p.a.book('orders').filter((o) => o.owner_id !== p.player.id && o.remaining_m3 >= load).sort((a, b) => b.price_J_per_m3 - a.price_J_per_m3)[0];
    if (order && act(p, 'take:deliver', () => p.a.take({ id: order.id, thing: ex.thing.id }))) return;
    if (square && (p.state.idleLoaded = (p.state.idleLoaded ?? 0) + 1) > 6) {
      p.state.idleLoaded = 0;
      act(p, 'program:tip', () => p.a.program(ex.thing.id, homeFirst(p, ex, [{ kind: 'dump', pos: [square.from[0] - 10, square.centre[1]], radius_m: 8 }])));
    }
    return;
  }
  if (square) act(p, 'program:dig', () => p.a.program(ex.thing.id, homeFirst(p, ex, [
    { kind: 'if', condition: { kind: 'battery_below', fraction: 0.4 }, then: [{ kind: 'charge', source: banks[0].id, to_fraction: 0.95 }] },
    { kind: 'dig', from: square.from, to: square.to, depth_m: 1, on_full: 'next' }])));
}
// The builder's fabricator builds a Pup whenever it holds the soil for one.
function fabricate(p, h) {
  const fab = h.find((x) => x.design_id === D.fabricator);
  if (!fab) return;
  const m = world.get(fab.id, p.player);
  if (m.thing.status === 'running' || m.thing.fabrication || m.thing.build) return;
  const soil = fab.load_m3 ?? m.state.load_m3 ?? 0;
  if (soil * 1500 > 260) act(p, 'command:build', () => p.a.command(fab.id, { kind: 'build', design_id: D['starter-buggy'] }));
}
function haul(p) {
  const orders = p.a.book('orders').filter((o) => o.owner_id !== p.player.id && o.remaining_m3 > 0);
  const loaded = p.a.machines().find((m) => (m.state?.load_m3 ?? 0) > 0.5 && idle(m.thing));
  if (orders[0] && loaded) act(p, 'take:deliver', () => p.a.take({ id: orders[0].id, thing: loaded.thing.id }));
}
function order(p) {
  const bin = p.a.holdings().find((x) => x.hopper_m3 > 0 && x.kind === 'placement');
  if (!bin) return;
  const open = p.a.book('orders').find((o) => o.owner_id === p.player.id && o.remaining_m3 > 0);
  if (!open && p.a.balance().available_J >= RESERVE_J + 6 * 4e8) act(p, 'post:delivery', () => p.a.post({ kind: 'delivery', bin: bin.id, soil: 'any', m3: 6, price_J_per_m3: 4e8, expires: later(5) }));
}
// Everyone but the paupers and the alt declines what it did not ask for.
const politeDecline = (p) => acceptGifts(p, () => false);

// ---- Measuring -----------------------------------------------------------------------
const levels = (site) => {
  const map = new Map();
  if (site !== SITE) return map;
  for (const id of thingsWithBattery()) map.set(id, world.get(id).state.battery_Wh * 3600);
  return map;
};
function thingsWithBattery() {
  const ids = [];
  for (const p of cast) for (const x of store.econ.market.holdings(SITE, p.player.id, '', 100000)) {
    const t = world.get(x.id).thing, s = statsOf(t.design_id);
    if (s?.perf.battery_Wh > 0) ids.push(x.id);
  }
  return ids;
}
const gini = (xs) => {
  const v = xs.map((x) => Math.max(0, x)).sort((a, b) => a - b), n = v.length, total = v.reduce((a, b) => a + b, 0);
  if (!n || !total) return 0;
  let sum = 0;
  v.forEach((x, i) => { sum += (2 * (i + 1) - n - 1) * x; });
  return sum / (n * total);
};
const series = [], tape = [], violations = [];
let mark = null, lastTrade = 0, ro = null;
const wedged = new Set(), refused = new Set();
function measure(sol) {
  const time = world.time();
  const energy = reads.siteEnergy(SITE).sols.find((s) => s.sol === sol);
  const k = (name) => energy?.kinds[name]?.J ?? 0;
  const rows = cast[0].a.balances();
  const bal = new Map(rows.map((r) => [r.owner.id, r]));
  let capacity = 0, stored = 0, asleep = 0, machines = 0, clogged = 0;
  const reasons = {};
  const per = {};
  for (const p of cast) {
    const h = store.econ.market.holdings(SITE, p.player.id, '', 100000).map(({ id }) => market.viewHolding(id, time));
    const b = bal.get(p.player.id) ?? { balance_J: 0, bank_J: 0, title_J: 0 };
    let cap = 0;
    for (const x of h) {
      const s = statsOf(x.design_id);
      if (x.bank) cap += s.perf.battery_Wh * 3600;
      if (x.kind === 'machine') {
        machines++;
        const t = world.get(x.id).thing;
        const reason = `${t.status}:${t.reason ?? ''}`;
        if (t.status === 'stopped' || t.status === 'waiting') reasons[reason] = (reasons[reason] ?? 0) + 1;
        if (s.perf.battery_Wh > 0 && x.battery_Wh <= s.perf.battery_Wh * 0.05 + 1e-6 && !['running'].includes(t.status)) asleep++;
      }
    }
    capacity += cap;
    stored += b.bank_J;
    if (b.title_J < 0 && b.bank_J >= cap * 0.99 && cap > 0) clogged++;
    per[p.name] = { kind: p.kind, balance_J: b.balance_J, bank_J: b.bank_J, title_J: b.title_J, capacity_J: cap,
      machines: h.filter((x) => x.kind === 'machine').length, banks: h.filter((x) => x.bank).length, plots: p.a.plots().length,
      recommended_J: h.reduce((sum, x) => sum + (x.recommended_J ?? 0), 0) };
  }
  const balances = cast.map((p) => per[p.name].balance_J);
  const owedUnreachable = rows.reduce((sum, r) => sum + Math.max(0, r.title_J), 0);
  const trades = reads.market(SITE, 'trades').trades.filter((t) => t.seq > lastTrade);
  for (const t of trades) tape.push({ sol, price_J: t.price_J, recommended_J: t.recommended_J, round_trip: Boolean(t.round_trip), buyer: byId.get(t.buyer_id)?.name, seller: byId.get(t.seller_id)?.name });
  if (trades.length) lastTrade = Math.max(...trades.map((t) => t.seq));
  // The observer's own reads of the meter: who took the public reactors' output, who printed by discharge.
  ro ??= new DatabaseSync(path.join(DATA, 'adf.db'), { readOnly: true });
  const name = (id) => byId.get(id)?.name ?? id;
  const reactorIn = Object.fromEntries(ro.prepare(`SELECT owner_id, sum(in_mJ) AS mJ FROM econ_charges WHERE source_id LIKE 'public-%'
    AND t1 > ? AND t1 <= ? GROUP BY owner_id`).all(solStart(sol), solStart(sol + 1)).map((r) => [name(r.owner_id), r.mJ / 1000]));
  const deposits = Object.fromEntries(ro.prepare(`SELECT owner_id, sum(mJ) AS mJ FROM econ_meter WHERE kind = 'deposit' AND sol = ? GROUP BY owner_id`)
    .all(sol).map((r) => [name(r.owner_id), r.mJ / 1000]));
  const buildBy = Object.fromEntries(ro.prepare("SELECT owner_id, sum(mJ) AS mJ FROM econ_meter WHERE kind = 'build' AND sol = ? GROUP BY owner_id").all(sol).map((r) => [name(r.owner_id), r.mJ / 1000]));
  const built = Object.fromEntries(ro.prepare("SELECT owner_id, count(*) AS n FROM things WHERE id LIKE 'built-%' GROUP BY owner_id").all().map((r) => [name(r.owner_id), r.n]));
  const rent = Object.fromEntries(ro.prepare("SELECT to_id, sum(J) AS J FROM econ_ledger WHERE kind = 'rent' GROUP BY to_id").all().map((r) => [name(r.to_id), r.J]));
  // A digger or hauler that cannot find its way: keep its row, program and plot for the landing agent.
  for (const p of cast.filter((q) => ['producer', 'builder'].includes(q.kind))) {
    for (const m of store.econ.market.holdings(SITE, p.player.id, '', 1000)) {
      const t = world.get(m.id).thing;
      if (t.kind !== 'machine' || t.status !== 'stopped' || t.reason !== 'no_path' || wedged.has(m.id)) continue;
      wedged.add(m.id);
      const row = ro.prepare('SELECT * FROM things WHERE id = ?').get(m.id), program = ro.prepare('SELECT json FROM thing_programs WHERE id = ?').get(m.id);
      writeFileSync(path.join(DATA, `../wedge-${path.basename(DATA)}-${m.id}.json`), JSON.stringify({ sol, owner: p.name, thing: row, program: program?.json ?? null,
        last_program: p.state.lastProgram?.[m.id] ?? null, plots: p.a.plots(), layout: store.econ.market.holdings(SITE, p.player.id, '', 1000).map(({ id }) => world.get(id).thing).map((x) => ({ id: x.id, name: x.name, pos: x.state.pos })) }, null, 1));
    }
  }
  // Power over the grid this sol: receipts of kind grid (wire) and energy (a machine's discharge into a bank under an order).
  const grid = { sold_J: 0, paid_J: 0, par_J: 0, machine_J: 0, by: {}, day: [0, 0], night: [0, 0] };
  try {
    for (const r of ro.prepare(`SELECT l.time, l.from_id, l.to_id, l.J, d.delivery FROM econ_deliveries d JOIN econ_ledger l ON l.seq = d.seq
      WHERE l.time > ? AND l.time <= ?`).all(solStart(sol), solStart(sol + 1))) {
      const d = JSON.parse(r.delivery);
      if (d.kind !== 'grid' && d.kind !== 'energy') continue;
      const e = (d.given_mJ ?? d.delivered_mJ ?? 0) / 1000;
      if (d.par) { grid.par_J += e; continue; }
      if (d.kind === 'energy') grid.machine_J += e;
      grid.sold_J += e; grid.paid_J += r.J;
      const seller = name(d.giver_owner ?? r.to_id);
      grid.by[seller] = (grid.by[seller] ?? 0) + e;
      const h = hourAt(r.time), slot = h >= 8 && h <= 16 ? grid.day : h < 6 || h > 19 ? grid.night : null;
      if (slot) { slot[0] += e; slot[1] += r.J; }
    }
  } catch { /* a tree without the grid */ }
  // A pauper's discharge refused at a bank under an order: keep what it was told and what the bank's orders were.
  for (const p of cast.filter((q) => q.kind === 'pauper')) {
    for (const m of store.econ.market.holdings(SITE, p.player.id, '', 1000)) {
      const t = world.get(m.id).thing;
      if (t.kind !== 'machine' || t.reason !== 'no_receiver' || refused.has(m.id) || refused.size >= 6) continue;
      refused.add(m.id);
      const prog = p.state.lastProgram?.[m.id], step = JSON.stringify(prog ?? []).match(/\{"kind":"discharge"[^}]*\}/)?.[0];
      const bank = step && JSON.parse(step).to;
      writeFileSync(path.join(DATA, `../receiver-${path.basename(DATA)}-${m.id}.json`), JSON.stringify({ sol, owner: p.name, thing: t, program: prog,
        orders: bank ? ro.prepare('SELECT id, kind, owner_id, taker_id, expires, terms FROM econ_market WHERE asset_id = ? ORDER BY id').all(bank) : null, time }, null, 1));
    }
  }
  const audit = auditEconomy({ econ: store.econ, world, time, levels, since: mark });
  for (const v of audit) violations.push({ sol, ...v });
  const row = { sol, time, generated_J: k('generated'), stored_J: k('stored'), curtailed_J: k('curtailed'), deposit_J: k('deposit'),
    reactor_direct_J: 0, used_J: energy?.used_J ?? 0, supply_J: rows.reduce((s, r) => s + r.balance_J, 0), stored_bank_J: stored, capacity_J: capacity,
    gini: gini(balances), asleep, machines, reasons, reactor_in: reactorIn, deposits, built, build_by: buildBy, rent, grid, grid_surplus_J: k('grid_surplus'), room_J: capacity - stored, clogged, owed_unreachable_J: owedUnreachable, trades: trades.length, audit: audit.length, per };
  series.push(row);
  return row;
}

// ---- The run ---------------------------------------------------------------------
mark = markEconomy({ econ: store.econ, world, time: world.time(), levels });
const startSol = solNow(), endSol = startSol + SOLS;
let lastSol = startSol;
const wall = performance.now();
let turnMs = 0, worst = 0;
console.log(`\nsol ${startSol} to ${endSol}: ${cast.length} players, acting every ${EVERY_MS / 60000} min`);
let loops = 0, walFile = null, walBytes = 0;
while (solNow() < endSol) {
  // Let the event loop run now and then: the store's WAL checkpointer is a timer on this thread.
  if (++loops % 30 === 0) await new Promise((resolve) => setImmediate(resolve));
  // Between turns, as an idle server's checkpointer would: at this speed the world writes almost
  // without pause and a passive checkpoint never completes, so the log would only grow.
  if (loops % 600 === 0) {
    walFile ??= new DatabaseSync(path.join(DATA, 'adf.db'));
    walBytes += statSync(path.join(DATA, 'adf.db-wal')).size;
    walFile.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }
  clock += STEP_MS;
  const begun = performance.now();
  step();
  const took = performance.now() - begun;
  turnMs += took;
  worst = Math.max(worst, took);
  for (const p of cast) {
    if (p.next > clock) continue;
    p.next = clock + EVERY_MS;
    act(p, 'tick', () => { POLICY[p.kind](p); if (!['pauper', 'alt', 'hostile'].includes(p.kind)) politeDecline(p); });
    step();
  }
  const sol = solNow();
  if (sol !== lastSol) {
    const row = measure(lastSol);
    lastSol = sol;
    const s = (performance.now() - wall) / 1000;
    console.log(`sol ${row.sol}: supply ${GJ(row.supply_J)} GJ in ${GJ(row.capacity_J)} GJ of banks, generated ${GJ(row.generated_J)}, curtailed ${row.generated_J ? (100 * row.curtailed_J / row.generated_J).toFixed(0) : 0}%, ` +
      `room ${GJ(row.room_J)}, grid sold ${GJ(row.grid.sold_J)} (machines ${GJ(row.grid.machine_J)}, par ${GJ(row.grid.par_J)}) at noon ${row.grid.day[0] ? (1000 * row.grid.day[1] / row.grid.day[0]).toFixed(0) : '-'} / night ${row.grid.night[0] ? (1000 * row.grid.night[1] / row.grid.night[0]).toFixed(0) : '-'} mJ/J, ` +
      `deposits ${GJ(row.deposit_J)}, reactors gave ${GJ(Object.values(row.reactor_in).reduce((a, b) => a + b, 0) * 1)} GJ, gini ${row.gini.toFixed(2)}, asleep ${row.asleep}/${row.machines}, trades ${row.trades}, audit ${row.audit}, crashes ${crashes.length} ` +
      `[${s.toFixed(0)} s wall, ${(s / (row.sol - startSol + 1)).toFixed(1)} s/sol, world ${(turnMs / 1000).toFixed(0)} s, worst step ${worst.toFixed(0)} ms]`);
  }
}

// ---- Report ----------------------------------------------------------------------------
const out = { src: SRC, seed: SEED, sols: SOLS, switches: [...SWITCHES], cast: cast.map((p) => ({ name: p.name, kind: p.kind, loaded: p.loaded, refused: p.refused, ok: p.ok, refusals: p.refusals })),
  landed: { ships: landed.landed.length, kept: landed.kept.length }, series, tape, violations, crashes, wall_s: (performance.now() - wall) / 1000 };
if (option('json')) writeFileSync(option('json'), JSON.stringify(out));
console.log('\n== Per persona every 10 sols (balance GJ / bank GJ / title GJ; machines, banks, plots)');
for (const row of series.filter((r, i) => i % 10 === 9 || i === series.length - 1)) {
  console.log(`sol ${row.sol}: ` + cast.map((p) => { const x = row.per[p.name]; return `${p.name} ${GJ(x.balance_J)}/${GJ(x.bank_J)}/${GJ(x.title_J)} (${x.machines}m ${x.banks}b ${x.plots}p)`; }).join('; '));
}
console.log('\n== Reactor charge by owner and deposits (GJ), stops, every 10 sols');
for (const row of series.filter((r, i) => i % 10 === 9 || i === series.length - 1)) {
  const f = (o) => Object.entries(o).map(([k, v]) => `${k} ${GJ(v)}`).join(', ');
  console.log(`sol ${row.sol}: reactors [${f(row.reactor_in)}] deposits [${f(row.deposits)}] stops ${JSON.stringify(row.reasons)}`);
}
console.log('\n== The grid every 10 sols: energy sold (GJ) by seller, price mJ/J at noon and night, room left empty');
for (const row of series.filter((r, i) => i % 10 === 9 || i === series.length - 1)) {
  const g = row.grid, price = ([e, j]) => e ? (1000 * j / e).toFixed(0) : '-';
  console.log(`sol ${row.sol}: sold ${GJ(g.sold_J)} [${Object.entries(g.by).map(([k, v]) => k + ' ' + GJ(v)).join(', ')}], par ${GJ(g.par_J)}, by machines ${GJ(g.machine_J)}, noon ${price(g.day)} night ${price(g.night)}, surplus sold ${GJ(row.grid_surplus_J)}, room ${GJ(row.room_J)}`);
}
// What a joule of title could and could not buy: every spending call, by what it was for.
const SPEND = { pay: /^pay/, machine: /^take:(buy|sell-to-bid|bid-built|wash)/, rent: /^take:rent/, loan: /^take:lend/, grid: /^take:(grid|starve|big|loop|own)|^post:(buy|loop)/,
  redeem: /^redeem/, socket: /^program:socket|socket/, delivery: /^post:delivery|^take:deliver/ };
console.log('\n== What title bought (calls that went through / refused, by code)');
for (const [what, re] of Object.entries(SPEND)) {
  let ok = 0; const no = {};
  for (const p of cast) {
    for (const [k, v] of Object.entries(p.ok)) if (re.test(k)) ok += v;
    for (const [k, v] of Object.entries(p.refusals)) if (re.test(k)) { const code = k.split(':').at(-1); no[code] = (no[code] ?? 0) + v; }
  }
  console.log(`  ${what.padEnd(9)} ok ${ok}, refused ${JSON.stringify(no)}`);
}
console.log('\n== Tape: ' + tape.length + ' trades');
for (const t of tape.slice(0, 40)) console.log(`  sol ${t.sol}: ${t.seller} -> ${t.buyer} at ${GJ(t.price_J)} GJ, recommended ${GJ(t.recommended_J)} GJ`);
console.log('\n== What each player did (ok) and was refused');
for (const p of cast) console.log(`  ${p.name}: ok ${JSON.stringify(p.ok)}\n      refused ${JSON.stringify(p.refusals)}`);
ro ??= new DatabaseSync(path.join(DATA, 'adf.db'), { readOnly: true });
console.log('\n== Ledger by kind (count, GJ), from -> to');
for (const r of ro.prepare('SELECT kind, from_id, to_id, count(*) AS n, sum(J) AS J FROM econ_ledger GROUP BY kind, from_id, to_id ORDER BY kind, J DESC').all()) {
  console.log(`  ${r.kind.padEnd(10)} ${String(byId.get(r.from_id)?.name ?? r.from_id).padEnd(12)} -> ${String(byId.get(r.to_id)?.name ?? r.to_id).padEnd(12)} ${String(r.n).padStart(5)}  ${GJ(r.J)}`);
}
out.ledger = ro.prepare('SELECT kind, from_id, to_id, count(*) AS n, sum(J) AS J FROM econ_ledger GROUP BY kind, from_id, to_id').all().map((r) => ({ ...r, from: byId.get(r.from_id)?.name, to: byId.get(r.to_id)?.name }));
if (option('json')) writeFileSync(option('json'), JSON.stringify(out));
console.log(`\n== Audit violations: ${violations.length}` + (violations.length ? '\n' + violations.slice(0, 20).map((v) => '  ' + JSON.stringify(v)).join('\n') : ''));
console.log(`== Crashes: ${crashes.length}` + (crashes.length ? '\n' + crashes.slice(0, 20).map((c) => '  ' + JSON.stringify(c)).join('\n') : ''));
console.log(`\nlog written: ${(walBytes / 1e9).toFixed(1)} GB (${(walBytes / 1e9 / SOLS).toFixed(2)} GB a sol, measured at each truncation)`);
console.log(`\n${SOLS} sols in ${out.wall_s.toFixed(0)} s wall (${(out.wall_s / SOLS).toFixed(1)} s a sol), world turns ${(turnMs / 1000).toFixed(0)} s`);
world.close();
store.close();
process.exit(violations.length || crashes.length ? 1 : 0);
