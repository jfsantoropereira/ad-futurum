// Which public reactors each landing spot reaches and comes home from, asked of
// the engine's own route search, and written into content/landing/{site}.json.
//   node tools/landing/reach.mjs [--minutes 240] [--out data/landing] [site ...]
//
// A throwaway world in open mode: the exhibit standing (its placements and
// machines, without their programs), the reactors seeded where
// tools/landing/spots.mjs puts them, every spot clear of the exhibit a plot of
// an owner of its own with its ship at the centre, and every plot closed to
// everyone else, which is the field at its fullest. On every spot, for each
// reactor, a small machine and a large one (DESIGNS) stand beside the ship
// with four fifths of what a public reactor charges a battery to (a fuller one
// has nothing to charge there: the step stops where it stands, public_charge_cap), and are given what a player would give:
// `charge <reactor>`, and when that has brought them into charge range,
// `go_to` the place they started from. A spot reaches a reactor when
// both machines did both. The file is then written through spots.mjs: a spot
// that reaches no reactor is rejected (`no_route`).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { openStore } from '../../server/storage.js';
import { publicReactorId, seedSeason0 } from '../../server/season0.js';
import { loadElevation } from '../../server/elevation.js';
import { makeWorld, newThing } from '../../server/world.js';
import { loadSiteAreas, loadSiteFeeds } from '../../server/world-land.js';
import { SITES } from '../../server/input.js';
import { computeDesign } from '../../shared/design.js';
import { machineModel } from '../../shared/sim/model.js';
import { PROGRAM_LIMITS } from '../../shared/sim/program.js';
import { PUBLIC } from '../../shared/constants.js';
import { candidates, makeSpots, spotsText } from './spots.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const opt = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const taken = ['minutes', 'out'].flatMap((name) => { const i = process.argv.indexOf('--' + name); return i < 0 ? [] : [i, i + 1]; });
const sites = process.argv.slice(2).filter((_, i) => !taken.includes(i + 2));
const MINUTES = Number(opt('minutes', 240)), OUT = opt('out', path.join(ROOT, 'data/landing'));
// A small machine and a large one: a spot reaches a reactor when both do.
const DESIGNS = ['starter-buggy.json', 'hauler.json'];
const START = Date.UTC(2026, 11, 10, 2), STEP_MS = 10000, FILL = 0.8 * PUBLIC.max_charge_fraction;
const content = path.join(ROOT, 'content/season0');
const designs = DESIGNS.map((file) => { const d = JSON.parse(readFileSync(path.join(content, file), 'utf8')), stats = computeDesign(d); return { file, stats, model: machineModel(stats, d) }; });
const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]), r2 = (v) => Math.round(v * 100) / 100;
mkdirSync(OUT, { recursive: true });

const t0 = performance.now(), work = [];
for (const site of sites.length ? sites : SITES) work.push({ site, c: await candidates(site) });

const dir = mkdtempSync(path.join(OUT, 'adf-reach-'));
const store = openStore(dir, 7);
const warn = console.warn;
console.warn = () => {};
const seeds = seedSeason0(store, content);
// The exhibit stands still (only its keep-outs and areas matter here), and the reactors stand where spots.mjs has them.
const pub = store.ensurePublic(), reactor = store.seededDesign('reactor-unit.json');
for (const [site, list] of seeds) {
  const c = work.find((w) => w.site === site)?.c;
  seeds.set(site, [...list.filter((entry) => entry.owner.id !== pub.id).map(({ program: _program, ...entry }) => entry),
    ...(c?.reactors ?? []).map((pos, i) => ({ id: publicReactorId(site, i + 1), site, design_id: reactor.id, name: `Public reactor ${i + 1}`, pos, heading: 0, owner: pub, kind: 'placement' }))]);
}
let time = START;
const world = await makeWorld(store, await loadElevation(ROOT, undefined, 'open'), { mode: 'open', auto: false, now: () => time, seeds,
  devPlacement: true, areas: loadSiteAreas(SITES, content), feeds: loadSiteFeeds(SITES, content), rebase: 'reset' });
console.warn = warn;
const to = async (t) => { time = t; while (world.runTurn()) await yieldTurn(); };
await to(START + 1000);

const ship = store.seededDesign('starship.json'), machines = [];
for (const { site, c } of work) {
  const things = [], half = c.side / 2;
  for (const spot of c.clear) {
    const owner = store.createPlayer(`reach ${spot.id}`.replace(/[^A-Za-z0-9 ]/g, ' '));
    world.land.grant(owner, site, { pos: spot.pos, side_m: c.side });
    things.push(newThing({ id: `ship-${spot.id}`, site, owner, design_id: ship.id, name: 'Ship', kind: 'placement', pos: spot.pos, battery_Wh: 0, time }));
    c.reactors.forEach((at, n) => designs.forEach((design, d) => {
      // Each in its own place along the plot's south side, clear of the ship.
      const pos = [spot.pos[0] + (n * designs.length + d - 2.5) * 12, spot.pos[1] + half - 14].map(r2);
      const id = `reach-${spot.id}-${n + 1}-${d + 1}`, source = publicReactorId(site, n + 1);
      things.push(newThing({ id, site, owner, design_id: store.seededDesign(design.file).id, name: id, pos, battery_Wh: FILL * design.stats.perf.battery_Wh, time, program: [{ kind: 'charge', source }] }));
      machines.push({ id, site, owner, spot: spot.id, reactor: n + 1, at, design, source, from: pos, full: FILL * design.stats.perf.battery_Wh, capacity: design.stats.perf.battery_Wh, phase: 'there',
        // (in charge range: outside the keep-out, within the range beyond the two hulls)
        range: c.keep_out_m + design.model.radius_m + PROGRAM_LIMITS.charge_range_m + 0.01 });
    }));
  }
  world.add(things, time);
}
const end = START + MINUTES * 60000;
for (let t = START + STEP_MS; t <= end && machines.some((m) => m.phase !== 'done'); t += STEP_MS) {
  await to(t);
  for (const m of machines) {
    if (m.phase === 'done') continue;
    const { thing, state } = world.get(m.id), stopped = thing.status === 'stopped';
    const charging = thing.current?.kind === 'charge' && thing.current.power.source === m.source;
    // There: charging at its reactor, or stood in range with a battery too near full to begin a charge (a short drive).
    if (m.phase === 'there' && (charging || stopped && thing.reason === 'done' && far(state.pos, m.at) <= m.range)) {
      Object.assign(m, { phase: 'back', there_Wh: m.full - state.battery_Wh, left_Wh: state.battery_Wh });
      world.program(m.owner, m.id, [{ kind: 'go_to', pos: m.from }]);
    } else if (m.phase === 'back' && stopped) {
      Object.assign(m, { phase: 'done', ok: thing.reason === 'done' && far(state.pos, m.from) < 1.5, minutes: (t - START) / 60000, back_Wh: m.left_Wh - state.battery_Wh });
    } else if (stopped) Object.assign(m, { phase: 'done', ok: false });
    if (m.phase === 'done' && !m.ok) m.why = `${m.there_Wh === undefined ? 'on the way there' : 'on the way back'}, ${thing.reason} at ${state.pos.map(Math.round)}`;
  }
}
for (const m of machines) {
  if (m.phase === 'done') continue;
  const { thing, state } = world.get(m.id);
  m.why = `${m.phase === 'there' ? 'on the way there' : 'on the way back'}, still ${thing.status}${thing.reason ? ' ' + thing.reason : ''} at ${state.pos.map(Math.round)} after ${MINUTES} min`;
}
world.close();
store.close();
rmSync(dir, { recursive: true, force: true });

const report = [];
for (const { site, c } of work) {
  const mine = machines.filter((m) => m.site === site), spots = {};
  for (const spot of c.clear) spots[spot.id] = c.reactors.map((_, n) => n + 1).filter((n) => mine.filter((m) => m.spot === spot.id && m.reactor === n).every((m) => m.ok));
  const out = await makeSpots(site, { reached: { reactors: c.reactors, spots } });
  writeFileSync(path.join(ROOT, `content/landing/${site}.json`), spotsText(out));
  const count = (design) => `${mine.filter((m) => m.design === design && m.ok).length} of ${mine.filter((m) => m.design === design).length}`;
  // For each kept spot, the small machine's trip to the nearest reactor it reaches.
  const nearest = out.spots.map((spot) => mine.filter((m) => m.ok && m.design === designs[0] && m.spot === spot.id && spot.reactors.includes(m.reactor)).sort((a, b) => far(spot.pos, a.at) - far(spot.pos, b.at))[0]);
  const tally = {};
  for (const m of mine.filter((x) => !x.ok)) { const key = `${m.design.file.replace('.json', '')} ${m.why.replace(/ at -?\d+,-?\d+.*/, '')}`; tally[key] = (tally[key] ?? 0) + 1; }
  report.push(`${site}: of ${mine.length} round trips, not completed: ${Object.entries(tally).map(([k, n]) => `${n} ${k}`).join('; ') || 'none'}`);
  if (!nearest.length) { report.push(`${site}: no spot reaches a reactor and back`); continue; }
  const trip = (m) => m.there_Wh + m.back_Wh, worst = nearest.reduce((a, b) => trip(b) > trip(a) ? b : a);
  const line = out.spots.map((s) => s.reactor_m);
  report.push(`${site}: reactors ${JSON.stringify(c.reactors)}; ${out.spots.length} spots kept of ${c.clear.length} clear of the exhibit (${c.clear.length - out.spots.length} reach no reactor and back), ` +
    `${out.spots.filter((s) => s.reactors.length === c.reactors.length).length} reach all three; round trips completed on a bare charge and go_to: ${DESIGNS.map((file, d) => `${file} ${count(designs[d])}`).join(', ')}; ` +
    `the nearest reactor a spot reaches is ${Math.round(line.reduce((a, b) => a + b, 0) / line.length)} m off in a straight line on average and ${Math.max(...line)} m at most; ` +
    `the round trip to it takes ${DESIGNS[0]} at most ${Math.round(trip(worst))} Wh (${Math.round(worst.there_Wh)} there, ${Math.round(worst.back_Wh)} back; ${worst.spot}) of its ${Math.round(worst.capacity)} Wh battery, and ${Math.round(Math.max(...nearest.map((m) => m.minutes)))} min with the charge only begun`);
  const lost = mine.filter((m) => !m.ok);
  report.push(...c.clear.filter((spot) => !spots[spot.id].length).map((spot) => `- ${spot.id} reaches no reactor: ${lost.filter((m) => m.spot === spot.id).map((m) => `${m.reactor} (${m.design.file.replace('.json', '')}) ${m.why}`).join('; ')}`));
}
writeFileSync(path.join(OUT, `reach-${work.map((w) => w.site).join('-')}.txt`), report.join('\n') + '\n');
console.log(report.join('\n'));
console.log(`\n${((performance.now() - t0) / 1000).toFixed(0)} s`);
