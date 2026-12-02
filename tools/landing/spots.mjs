// Makes content/landing/{site}.json, the spots ships land on, from the Season 0
// layouts' fleet spots (docs/ECONOMY.md, Slice 2, Landing).
//   node tools/landing/spots.mjs [site ...]        writes the files
//   node tools/landing/spots.mjs --check [site ...] exits 1 if a file is not what it would write
//
// A spot is kept when its 120 m plot, grown by the 8 m gap every parcel keeps:
// - meets no FOUNDER area (the fleet fields are no longer areas; the ground the
//   exhibit's crews work in them is: `works-*`, tools/base/workareas.mjs);
// - meets no exhibit placement's keep-out and no exhibit machine's start;
// - comes within 11 m (the gap plus a machine's radius) of no exhibit program's
//   path or work, and within the gap of no road's edge;
// - stands on ground good to drive: on a 4 m grid, no ice, under 15% rock or
//   ice-cemented ground, under 5% steeper than 30 in 100;
// - reaches at least one public reactor and comes home again, by the engine's
//   own route search: tools/landing/reach.mjs lands a small machine and a large
//   one on every spot, with every plot closed, tells each `charge <reactor>`
//   and then `go_to` its place, and writes which reactors each spot reached.
//   This tool carries that over while the spots and the reactors are where
//   they were, and says so (it throws) when they are not: run reach.mjs again.
// Kept spots are given out in order of distance from the landing-zone gate.
// Each says which reactors it reaches (`reactors`, by number) and how far the
// nearest of them is in a straight line (`reactor_m`).
//
// The three public reactors (server/season0.js seeds them as PUBLIC's
// placements, from this file) are spread over the field, so that most spots
// have a short drive to one: each where its keep-out, and a machine charging
// at its edge, is clear of every plot, area, road, exhibit placement and
// program, on flat ground, no two keep-outs meeting; of such places the three
// with the least drive, as the crow flies, from every spot to its nearest.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadTerrainModel } from '../../shared/terrain/node.js';
import { describeDesign, LANDING } from '../../server/landing.js';
import { crossesRect, inPolygon, polygonMeetsRect } from '../../server/world-land.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SITES = ['jezero', 'korolev'];
const RULES = {
  gap_m: LANDING.plot_gap_m, program_m: LANDING.plot_gap_m + 3, ground_step_m: 4,
  max_rough: 0.15, max_steep: 0.05, steep: 0.30,
  // A reactor further off than this, in a straight line, does not count as reached.
  travel_m: 4096,
  // Beyond a reactor's keep-out: a machine in charge range of it (5 m) and its hull. Between two keep-outs, a lane.
  reactor_stand_m: 12, reactor_lane_m: 8, reactor_flat_m: 12, reactor_step_m: 25,
};
const round = (v) => Math.round(v * 100) / 100;
const grow = (r, m) => [r[0] - m, r[1] - m, r[2] + m, r[3] + m];
const rectAt = ([x, z], side) => [x - side / 2, z - side / 2, x + side / 2, z + side / 2];
const circleMeetsRect = ([x, z], r, rect) => Math.hypot(x - Math.max(rect[0], Math.min(rect[2], x)), z - Math.max(rect[1], Math.min(rect[3], z))) < r;
const segmentNear = (a, b, [x, z], r) => {
  const dx = b[0] - a[0], dz = b[1] - a[1], d = dx * dx + dz * dz;
  const f = d ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / d)) : 0;
  return Math.hypot(a[0] + f * dx - x, a[1] + f * dz - z) < r;
};
const design = (file) => JSON.parse(readFileSync(`${ROOT}content/season0/${file}`, 'utf8'));

/** Every exhibit program's path (go_to legs in step order, closed into a loop) and work (rectangles, lines, discs). */
function programShapes(machine) {
  const legs = [], works = [];
  const points = [machine.pos, ...(machine.route ?? [])];
  const walk = (steps) => {
    for (const step of steps ?? []) {
      if (step.kind === 'go_to') points.push(step.pos);
      if (step.kind === 'dig' && step.escape) works.push({ disc: step.escape, r: 20 });
      else if (step.kind === 'dig') works.push({ rect: [Math.min(step.from[0], step.to[0]), Math.min(step.from[1], step.to[1]),
        Math.max(step.from[0], step.to[0]), Math.max(step.from[1], step.to[1])] });
      if (['grade', 'sinter'].includes(step.kind)) works.push({ line: [step.from, step.to], r: (step.width_m ?? 0) / 2 });
      if (step.kind === 'dump') works.push({ disc: step.pos, r: step.radius_m ?? 0 });
      if (step.kind === 'stockpile') works.push({ polygon: step.polygon });
      walk(step.steps); walk(step.then); walk(step.else);
      for (const branch of Object.values(step.on ?? {})) walk(branch);
    }
  };
  walk(machine.program);
  for (let i = 1; i < points.length; i++) legs.push([points[i - 1], points[i]]);
  if (machine.program && points.length > 2) legs.push([points.at(-1), points[1]]);
  return { legs, works };
}

function exhibit(layout) {
  const radii = new Map();
  const radius = (file) => {
    if (!radii.has(file)) radii.set(file, describeDesign(design(file)).radius_m ?? 0);
    return radii.get(file);
  };
  return {
    keepOuts: [...layout.placements.map((p) => ({ pos: p.pos, r: radius(p.file), key: p.key })),
      ...layout.machines.map((m) => ({ pos: m.pos, r: radius(m.file), key: m.key }))],
    programs: layout.machines.filter((m) => m.program).map((m) => ({ key: m.key, ...programShapes(m) })),
    roads: layout.links.filter((l) => l.type === 'road').map((l) => ({ id: l.id, points: l.points, r: l.width_m / 2 })),
    // Every area is the exhibit's, and none is open to another owner's machine.
    areas: layout.areas,
    closed: layout.areas,
  };
}

/** Why a box (a plot grown by the gap, or a reactor's keep-out as a square) is not clear of the exhibit, or []. */
function conflicts(box, ex, programPad) {
  const why = [];
  if (ex.areas.some((a) => polygonMeetsRect(a.polygon, box))) why.push('founder_area');
  if (ex.keepOuts.some(({ pos, r }) => circleMeetsRect(pos, r, box))) why.push('placement');
  const near = grow(box, programPad);
  if (ex.programs.some(({ legs, works }) => legs.some(([a, b]) => crossesRect(a, b, near)) || works.some((w) =>
    w.rect ? w.rect[0] < near[2] && w.rect[2] > near[0] && w.rect[1] < near[3] && w.rect[3] > near[1]
      : w.line ? crossesRect(w.line[0], w.line[1], grow(near, w.r))
        : w.disc ? circleMeetsRect(w.disc, w.r, near) : polygonMeetsRect(w.polygon, near)))) why.push('program');
  if (ex.roads.some(({ points, r }) => points.slice(1).some((b, i) => crossesRect(points[i], b, grow(box, r))))) why.push('road');
  return why;
}

function groundOf(model, rect, step) {
  let n = 0, rough = 0, steep = 0, ice = 0;
  for (let z = rect[1]; z <= rect[3] + 1e-9; z += step) for (let x = rect[0]; x <= rect[2] + 1e-9; x += step) {
    n++;
    const m = model.materialAt(x, z);
    if (m === 'ice') ice++;
    if (m === 'rock' || m === 'ice_cemented') rough++;
    const gx = (model.heightAt(x + 2, z) - model.heightAt(x - 2, z)) / 4, gz = (model.heightAt(x, z + 2) - model.heightAt(x, z - 2)) / 4;
    if (Math.hypot(gx, gz) > RULES.steep) steep++;
  }
  return { ice: ice / n, rough: rough / n, steep: steep / n };
}

/** The three places for a reactor with the least straight drive from every spot to its nearest. */
function proposeReactors(model, ex, plots, centres, radius) {
  const box = [Math.min(...centres.map((p) => p[0])), Math.min(...centres.map((p) => p[1])),
    Math.max(...centres.map((p) => p[0])), Math.max(...centres.map((p) => p[1]))];
  const search = grow(box, radius + 400), step = RULES.reactor_step_m, room = radius + RULES.reactor_stand_m;
  const places = [];
  // Every road and every leg of a program as one list, each with the room to keep from it.
  const lines = [...ex.roads.flatMap(({ points, r }) => points.slice(1).map((b, i) => [points[i], b, r + room])),
    ...ex.programs.flatMap(({ legs }) => legs.map(([a, b]) => [a, b, room + RULES.program_m]))];
  const nearLine = (pos) => lines.some(([a, b, r]) => Math.min(a[0], b[0]) - r < pos[0] && Math.max(a[0], b[0]) + r > pos[0] &&
    Math.min(a[1], b[1]) - r < pos[1] && Math.max(a[1], b[1]) + r > pos[1] && segmentNear(a, b, pos, r));
  for (let z = Math.ceil(search[1] / step) * step; z <= search[3]; z += step) {
    for (let x = Math.ceil(search[0] / step) * step; x <= search[2]; x += step) {
      const pos = [x, z];
      if (plots.some((rect) => circleMeetsRect(pos, room, grow(rect, RULES.gap_m)))) continue;
      if (ex.keepOuts.some((k) => Math.hypot(k.pos[0] - x, k.pos[1] - z) < k.r + room) || nearLine(pos)) continue;
      // (the areas against the keep-out's square: more room than the disc needs)
      if (conflicts(rectAt(pos, 2 * room), { ...ex, keepOuts: [], roads: [], programs: [] }, 0).length) continue;
      const g = groundOf(model, rectAt(pos, 2 * RULES.reactor_flat_m), 4);
      if (!g.ice && !g.steep && g.rough <= RULES.max_rough) places.push(pos);
    }
  }
  const apart = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) >= 2 * room + RULES.reactor_lane_m;
  const cost = (set) => centres.reduce((sum, p) => sum + Math.min(...set.map((q) => Math.hypot(p[0] - q[0], p[1] - q[1]))), 0);
  const spans = places.map((place) => Float64Array.from(centres, (p) => Math.hypot(p[0] - place[0], p[1] - place[1])));
  // One at a time where it helps most, then each moved while that helps. The first found wins a tie.
  const chosen = [];
  const best = (others) => {
    const had = centres.map((p) => Math.min(Infinity, ...others.map((q) => Math.hypot(p[0] - q[0], p[1] - q[1]))));
    let found = null, least = Infinity;
    places.forEach((place, i) => {
      if (!others.every((q) => apart(place, q))) return;
      let c = 0;
      for (let k = 0; k < had.length && c < least; k++) c += Math.min(had[k], spans[i][k]);
      if (c < least) { least = c; found = place; }
    });
    return found;
  };
  for (let n = 0; n < 3; n++) {
    const place = best(chosen);
    if (!place) return null;
    chosen.push(place);
  }
  for (let round = 0, moved = true; moved && round < 8; round++) {
    moved = false;
    for (let n = 0; n < 3; n++) {
      const others = chosen.filter((_, i) => i !== n), place = best(others);
      if (place && cost([...others, place]) < cost(chosen) - 1e-9) { chosen[n] = place; moved = true; }
    }
  }
  return chosen.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The spots clear of the exhibit on good ground, and where the reactors stand:
 * what tools/landing/reach.mjs drives.
 */
export async function candidates(site) {
  const layout = JSON.parse(readFileSync(`${ROOT}content/season0/site-${site}.json`, 'utf8'));
  const model = await loadTerrainModel(site);
  const ex = exhibit(layout), side = LANDING.plot_side_m, gate = layout.landing.gate;
  const reactor = describeDesign(design('reactor-unit.json'));
  const seen = layout.landing.fleet_spots.map((pos, index) => {
    const rect = rectAt(pos, side), why = conflicts(grow(rect, RULES.gap_m), ex, RULES.program_m - RULES.gap_m);
    const g = groundOf(model, rect, RULES.ground_step_m);
    if (g.ice > 0 || g.rough >= RULES.max_rough || g.steep >= RULES.max_steep) why.push('ground');
    return { id: `${site}-${String(index + 1).padStart(3, '0')}`, index, pos, rect, why, ground: { rough: round(g.rough), steep: round(g.steep) } };
  });
  const clear = seen.filter(({ why }) => !why.length);
  const reactors = proposeReactors(model, ex, clear.map(({ rect }) => rect), clear.map(({ pos }) => pos), reactor.radius_m);
  return { layout, model, side, gate, seen, clear, keep_out_m: round(reactor.radius_m), reactors: reactors?.map((pos) => pos.map(round)) ?? [] };
}

/**
 * The file. `reached` is what reach.mjs has just driven, `{ reactors, spots: { id: [reactor numbers] } }`;
 * left out, it is what the file already holds, good only for the same reactors.
 */
export async function makeSpots(site, { reached } = {}) {
  const { side, gate, seen, clear, keep_out_m, reactors } = await candidates(site);
  if (!reached) {
    let file = null;
    try { file = JSON.parse(readFileSync(`${ROOT}content/landing/${site}.json`, 'utf8')); } catch {}
    // (a spot the file rejects for want of a route reached none)
    reached = { reactors: file?.public_reactors?.positions?.map(({ pos }) => pos), spots: Object.fromEntries([
      ...(file?.spots ?? []).map((s) => [s.id, s.reactors ?? []]), ...(file?.rejected ?? []).filter((s) => s.why.includes('no_route')).map((s) => [s.id, []])]) };
  }
  const known = same(reached.reactors, reactors) && clear.every(({ id }) => reached.spots[id]);
  if (!known) throw new Error(`content/landing/${site}.json: what it says each spot reaches is not for these spots and reactors: run node tools/landing/reach.mjs ${site}`);
  const far = (pos, n) => Math.hypot(pos[0] - reactors[n - 1][0], pos[1] - reactors[n - 1][1]);
  for (const spot of clear) {
    spot.reactors = reached.spots[spot.id].filter((n) => far(spot.pos, n) <= RULES.travel_m);
    if (!spot.reactors.length) spot.why.push('no_route');
  }
  const kept = seen.filter(({ why }) => !why.length)
    .sort((a, b) => Math.hypot(a.pos[0] - gate[0], a.pos[1] - gate[1]) - Math.hypot(b.pos[0] - gate[0], b.pos[1] - gate[1]) || a.index - b.index);
  return {
    format: 'adf-landing/2', site,
    note: 'Made by tools/landing/spots.mjs from content/season0/site-' + site + '.json, with the reactors tools/landing/reach.mjs found each spot to reach; do not edit by hand. Spots are given out in this order (server/landing.js).',
    plot_side_m: side, rules: RULES,
    spots: kept.map(({ id, pos, ground, reactors: reaches }) => ({ id, pos, gate_m: Math.round(Math.hypot(pos[0] - gate[0], pos[1] - gate[1])),
      reactor_m: Math.round(Math.min(...reaches.map((n) => far(pos, n)))), ground, reactors: reaches })),
    public_reactors: {
      owner: 'PUBLIC', design_file: 'reactor-unit.json', keep_out_m,
      positions: reactors.map((pos) => ({ pos })),
    },
    rejected: seen.filter(({ why }) => why.length).map(({ id, pos, why }) => ({ id, pos, why })),
  };
}

/** The file's text: one line for each point, so a route reads as a list. */
export const spotsText = (out) => JSON.stringify(out, null, 1).replace(/\[\s*(-?[\d.]+),\s*(-?[\d.]+)\s*\]/g, '[$1, $2]') + '\n';

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  const sites = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  let stale = 0;
  mkdirSync(`${ROOT}content/landing`, { recursive: true });
  for (const site of sites.length ? sites : SITES) {
    const text = spotsText(await makeSpots(site)), file = `${ROOT}content/landing/${site}.json`;
    const out = JSON.parse(text);
    console.log(`${site}: ${out.spots.length} spots, ${out.rejected.length} rejected (${Object.entries(out.rejected.flatMap((r) => r.why)
      .reduce((m, w) => ({ ...m, [w]: (m[w] ?? 0) + 1 }), {})).map(([w, n]) => `${w} ${n}`).join(', ')}), reactors ${JSON.stringify(out.public_reactors.positions.map((p) => p.pos))}`);
    if (check) {
      let old = '';
      try { old = readFileSync(file, 'utf8'); } catch {}
      if (old !== text) { stale++; console.log(`${file} is out of date`); }
    } else writeFileSync(file, text);
  }
  if (stale) process.exitCode = 1;
}
