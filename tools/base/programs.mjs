#!/usr/bin/env node
// Season 0: what each founder machine does from the opening day on, as a
// program for the machine engine (docs/WORLD.md), and the feed bins' take.
//
//   node tools/base/programs.mjs [jezero] [korolev]
//
// Reads content/season0/site-<site>.json as tools/base/works2.mjs and
// heights.mjs left it and writes back, for every machine, where it starts,
// `job` (what the program does, in words) and `program`; and `feeds`.
// tools/base/regen.sh runs it last. It reads only the layout and the shared
// terrain, so it gives the same answer every time.
//
// What the programs are made of is what the engine has: drive, dig, load and
// transfer, tip onto a heap, grade, sinter, charge, wait. Jobs the engine has
// no action for are not acted out: a crane handler and a cable plough stand
// where they are with no program. Every position below comes from the layout
// (roads, areas, the quarry, pads, bays, banks); the few choices that are
// judgement are the constants here.
//
// Rates are the engine's, from the designs. Two things follow that the works
// programme's words did not expect:
//  - The plants take about 11 m3 of feed a sol and one Badger and one Mule
//    move about 49 m3 an hour. So the quarry crews first stock the
//    run-of-quarry heap (and at Jezero top up the spoil heaps) at machine
//    rate, which lasts days, and after that each Mule stands at its bin and
//    feeds it as it empties.
//  - A paver sinters from its battery and the engine has no trailing cable;
//    the only sources are the battery banks in town. Pavers shuttle between
//    the pad and the banks along the roads, which is about a fifth of their
//    time heating. Each has its own strip of the pad.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTerrainModel } from '../../shared/terrain/node.js';
import { computeDesign } from '../../shared/design.js';
import { machineModel } from '../../shared/sim/model.js';
// (the world's validator: the shared one and the world's own actions, such as a digger's escape)
import { validateWorldProgram as validateProgram } from '../../server/world-program.js';
import { createGround } from '../../shared/ground.js';
import { lattice, terrainProvider } from '../../shared/sim/terrain.js';
import { intersectsCircle } from '../../shared/sim/route.js';
import { legs } from '../../server/world-actions.js';
import { workAreas } from './workareas.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTENT = path.resolve(here, '../../content/season0');
const r2 = (v) => Math.round(v * 100) / 100 || 0;
const P2 = (p) => [r2(p[0]), r2(p[1])];
const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const unit = (a, b) => { const d = dist(a, b) || 1; return [(b[0] - a[0]) / d, (b[1] - a[1]) / d]; };
const add = (p, d, k = 1) => [p[0] + d[0] * k, p[1] + d[1] * k];
// On the map (x east, z south) the right-hand side of a heading d.
const right = (d) => [-d[1], d[0]];
/** Kept for tools/machines/check.mjs's report: the bank a machine's middle once had to keep under (the engine now checks each axle and the belly). */
export const BANK_M = 1.2;
const forever = (steps) => [{ kind: 'repeat', until: { kind: 'battery_below', fraction: 0 }, steps }];
const wait = (seconds) => ({ kind: 'wait', seconds });
const go = (points) => points.map((p) => ({ kind: 'go_to', pos: P2(p) }));

// Where live left a machine that the engine's route search cannot bring back from, by site, and the first move that
// frees it: Korolev's first Mule stopped (no_path) beside the tailings at [1559.08, -418.63], where its old loop
// crossed them. From that spot the search for a way to any leg of its loop gives up at once; from 3 m north of it
// the search reaches the loop's first leg, and its loading place from there. The move is the fallback of the loop's first leg (a program is too
// shallow for it to carry a fallback of its own). (A site-wide route search is on its way in the engine; this goes then.)
const ADRIFT = { korolev: { 'hauler-1': [1559.08, -415.63] } };

// Where live left a digger shut in its own cut (banks of 1.3 to 2.5 m all round, for days), by site, and exits the
// engine's escape reaches from there: each was tried on a copy of a backup.
const BOXED = { jezero: { 'excavator-1': [[-710, -1479.25], [-734, -1468]], 'excavator-2': [[-764, -1451], [-774, -1451]] } };

// What a Badger does when it cannot drive out of a cut to `home`: the engine's escape, a ramp cut and filled from
// where it stands to a point within 20 m, towards up to three exits in turn (one out of range, or that it cannot
// finish, says no_exit at once and the next is tried), and then the drive again. The exits are those known to free
// a machine live has lost, and after them two on opposite sides of its first cut, 8 m out: beyond the bank and what
// has slumped from it, and one of them within 20 m of anywhere in an 18 m cut. (Three, and no more: a forecast
// follows sixteen fallbacks and then stops the program, and the cuts' own come first.)
function wayOut(S, key, boxes, home) {
  const inCut = (p) => boxes.some((b) => p[0] > b[0] - 4 && p[0] < b[2] + 4 && p[1] > b[1] - 4 && p[1] < b[3] + 4);
  const b = boxes[0], c = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], hx = (b[2] - b[0]) / 2 + 8, hz = (b[3] - b[1]) / 2 + 8;
  const pairs = [[[c[0] - hx, c[1]], [c[0] + hx, c[1]]], [[c[0], c[1] - hz], [c[0], c[1] + hz]]]
    .map((pair) => pair.filter((q) => !inCut(q) && S.clear(q, 3)).sort((q, r) => dist(q, home) - dist(r, home)))
    .sort((q, r) => r.length - q.length || dist(q[0] ?? home, home) - dist(r[0] ?? home, home));
  const exits = [...(BOXED[S.site]?.[key] ?? []), ...pairs[0]].slice(0, 3);
  return [...exits.map((q) => ({ kind: 'dig', escape: P2(q), on: { no_exit: quiet, dump_full: quiet } })),
    // (still no way: look again in half an hour, which also ends the forecast)
    { kind: 'go_to', pos: home, on: { no_path: [wait(1800)] } }];
}

const models = new Map();
function modelOf(file) {
  if (!models.has(file)) {
    const d = JSON.parse(fs.readFileSync(path.join(CONTENT, file), 'utf8'));
    models.set(file, machineModel(computeDesign(d), d));
  }
  return models.get(file);
}

// ---- Roads ---------------------------------------------------------------
// The layout's roads as a graph with a node every few metres, joined where
// one road meets another. A trip is the shortest way along it, thinned to as
// few points as keep the machine on the carriageway, and moved to the right
// of the centre line so that traffic each way has its own side.
function roadNet(V) {
  const nodes = [], roads = V.links.filter((l) => l.type === 'road');
  const link = (a, b) => { const d = dist(nodes[a].p, nodes[b].p); nodes[a].to.push([b, d]); nodes[b].to.push([a, d]); };
  for (const road of roads) {
    let prev = -1;
    for (let i = 0; i < road.points.length; i++) {
      const a = road.points[i], b = road.points[i + 1];
      const n = b ? Math.max(1, Math.ceil(dist(a, b) / 6)) : 1;
      for (let k = 0; k < (b ? n : 1); k++) {
        const p = b ? [a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n] : a;
        nodes.push({ p, w: road.width_m, road: road.id, to: [] });
        if (prev >= 0) link(prev, nodes.length - 1);
        prev = nodes.length - 1;
      }
    }
  }
  // Where roads meet: each node to the nearest node of every other road that lies on its carriageway.
  for (let i = 0; i < nodes.length; i++) {
    const best = new Map();
    for (let j = 0; j < nodes.length; j++) {
      if (nodes[j].road === nodes[i].road) continue;
      const d = dist(nodes[i].p, nodes[j].p);
      if (d <= Math.max(nodes[i].w, nodes[j].w) / 2 + 1 && d < (best.get(nodes[j].road)?.d ?? Infinity)) best.set(nodes[j].road, { j, d });
    }
    for (const { j } of best.values()) if (!nodes[i].to.some(([k]) => k === j)) link(i, j);
  }
  // A road that ends on a district floor short of the next road (the quarry road does) is joined to it across the floor.
  for (const road of roads) {
    const own = nodes.map((n, i) => (n.road === road.id ? i : -1)).filter((i) => i >= 0);
    if (own.some((i) => nodes[i].to.some(([j]) => nodes[j].road !== road.id))) continue;
    let best = null;
    for (const i of [own[0], own.at(-1)]) for (let j = 0; j < nodes.length; j++) {
      if (nodes[j].road === road.id) continue;
      const d = dist(nodes[i].p, nodes[j].p);
      if (d < 90 && d < (best?.d ?? Infinity)) best = { i, j, d };
    }
    if (best) link(best.i, best.j);
  }
  const nearest = (p) => { let b = 0; for (let i = 1; i < nodes.length; i++) if (dist(nodes[i].p, p) < dist(nodes[b].p, p)) b = i; return b; };

  function path(from, to) {
    const s = nearest(from), e = nearest(to);
    const cost = new Float64Array(nodes.length).fill(Infinity), back = new Int32Array(nodes.length).fill(-1), done = new Uint8Array(nodes.length);
    cost[s] = 0;
    for (;;) {
      let u = -1;
      for (let i = 0; i < nodes.length; i++) if (!done[i] && cost[i] < Infinity && (u < 0 || cost[i] < cost[u])) u = i;
      if (u < 0 || u === e) break;
      done[u] = 1;
      for (const [v, d] of nodes[u].to) if (cost[u] + d < cost[v]) { cost[v] = cost[u] + d; back[v] = u; }
    }
    if (cost[e] === Infinity) return null;
    const out = [];
    for (let n = e; n >= 0; n = back[n]) out.push(n);
    return { nodes: out.reverse(), length: cost[e] };
  }

  // Douglas-Peucker on node indices.
  function thin(list, tolerance) {
    if (list.length < 3) return list;
    const a = nodes[list[0]].p, b = nodes[list.at(-1)].p, d = unit(a, b), L = dist(a, b);
    let worst = 0, at = 0;
    for (let i = 1; i < list.length - 1; i++) {
      const p = nodes[list[i]].p, s = Math.max(0, Math.min(L, (p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1]));
      const off = dist(p, add(a, d, s));
      if (off > worst) { worst = off; at = i; }
    }
    if (worst <= tolerance) return [list[0], list.at(-1)];
    return [...thin(list.slice(0, at + 1), tolerance).slice(0, -1), ...thin(list.slice(at), tolerance)];
  }

  /**
   * The way by road between the road points nearest two places: for each point
   * of it the places a machine may take, the right-hand lane first, then the
   * crown of the road, then the other lane (lamps and beacons stand along the
   * verges, and one may reach into a lane).
   */
  function lane(from, to, tolerance = 0.75) {
    const found = path(from, to);
    if (!found) return null;
    const kept = thin(found.nodes, tolerance), points = [];
    for (let i = 0; i < kept.length; i++) {
      const p = nodes[kept[i]].p, a = nodes[kept[Math.max(0, i - 1)]].p, b = nodes[kept[Math.min(kept.length - 1, i + 1)]].p;
      const side = right(unit(a, b)), off = Math.min(nodes[kept[i]].w / 4, 2.4);
      points.push([add(p, side, off), p, add(p, side, -off)]);
    }
    return { points, length: found.length, first: nodes[found.nodes[0]].p, last: nodes[found.nodes.at(-1)].p };
  }
  return { nodes, lane, nearest: (p) => nodes[nearest(p)].p, road: (id) => roads.find((r) => r.id === id), roads };
}

// ---- Driving, as the engine will judge it -----------------------------------
// Every leg a program names is tried here with the engine's own test of a
// straight drive (server/world-actions.js legs(): wheel stance, grade and roll
// limits for the design and its load on that ground, stones, ice) and against
// the keep-outs of everything that stands. A hop the engine would have to
// search a way round is searched here instead, once, and written into the
// program as points: the scheduler then plans straight legs and nothing else.
function driver(V, terrain, net) {
  const provider = terrainProvider(terrain.provider());
  const ground = createGround(lattice(provider, { blocks: 65536 }));
  const segments = net.roads.flatMap((r) => r.points.slice(1).map((b, i) => ({ a: r.points[i], b, r: r.width_m / 2 })));
  const site = { ground, provider, onRoad: (x, z) => segments.some(({ a, b, r }) => intersectsCircle(a, b, x, z, r)) };
  const CELL = 64, index = new Map();
  for (const p of V.placements) {
    const r = modelOf(p.file).structure_radius_m, k = { x: p.pos[0], z: p.pos[1], r };
    for (let cx = Math.floor((k.x - r - 4) / CELL); cx <= Math.floor((k.x + r + 4) / CELL); cx++) {
      for (let cz = Math.floor((k.z - r - 4) / CELL); cz <= Math.floor((k.z + r + 4) / CELL); cz++) {
        const key = cx + ':' + cz;
        if (!index.has(key)) index.set(key, []);
        index.get(key).push(k);
      }
    }
  }
  const near = (x0, z0, x1, z1) => {
    const out = new Set();
    for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx++) for (let cz = Math.floor(z0 / CELL); cz <= Math.floor(z1 / CELL); cz++) for (const k of index.get(cx + ':' + cz) ?? []) out.add(k);
    return out;
  };
  const testers = new Map();
  const tester = (file, loaded) => {
    const key = file + (loaded ? '+' : '');
    if (!testers.has(key)) {
      const model = modelOf(file);
      testers.set(key, { model, test: legs(site, { kind: 'machine', deployed: true, state: { pos: [0, 0], soil: [0, 0] } }, model, loaded ? model.hopper_kg : 0) });
    }
    return testers.get(key);
  };
  /** Is this spot clear of every keep-out for a machine of this radius? */
  const clear = (p, radius, margin = 0.3) => { for (const k of near(p[0] - 20, p[1] - 20, p[0] + 20, p[1] + 20)) if (Math.hypot(k.x - p[0], k.z - p[1]) < k.r + radius + margin) return false; return true; };
  // Ground no route may cross: the benches, which will not stay as the terrain has them.
  const avoid = [];
  const crosses = (a, b, box) => {
    const n = Math.max(1, Math.ceil(dist(a, b)));
    for (let i = 0; i <= n; i++) { const x = a[0] + (b[0] - a[0]) * i / n, z = a[1] + (b[1] - a[1]) * i / n; if (x > box[0] && x < box[2] && z > box[1] && z < box[3]) return true; }
    return false;
  };
  /** Would the engine drive this leg straight? `who`: { file, loaded }. */
  function can(a, b, who) {
    if (dist(a, b) < 1e-6) return true;
    if (avoid.some((box) => crosses(a, b, box))) return false;
    const { model, test } = tester(who.file, false), radius = model.radius_m + 0.15;
    for (const k of near(Math.min(a[0], b[0]) - 4, Math.min(a[1], b[1]) - 4, Math.max(a[0], b[0]) + 4, Math.max(a[1], b[1]) + 4)) if (intersectsCircle(a, b, k.x, k.z, k.r + radius)) return false;
    if (!(test.edge(a, b) > 0)) return false;
    if (who.loaded && model.hopper_kg && !(tester(who.file, true).test.edge(a, b) > 0)) return false;
    // (The engine stands a machine on each axle and on its belly, so its own leg test is the whole of it:
    // the rule this file once kept, no more than BANK_M of change within 2 m, is no longer needed.)
    return true;
  }
  const WORKED = new Set(['floor', 'plaza', 'apron', 'platform', 'slab', 'road', 'avenue']);
  const rough = (a, b) => { const n = Math.max(1, Math.ceil(dist(a, b) / 3)); let m = 0; for (let i = 0; i <= n; i++) if (!WORKED.has(terrain.surfaceAt(a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n))) m++; return m * dist(a, b) / (n + 1); };

  /** A way round, on a 6 m grid: the points from a to b, or null. */
  function search(a, b, who, { step = 6, pad = 140, most = 60000 } = {}) {
    const box = [Math.min(a[0], b[0]) - pad, Math.min(a[1], b[1]) - pad, Math.max(a[0], b[0]) + pad, Math.max(a[1], b[1]) + pad];
    const key = (i, j) => i * 100003 + j, at = (i, j) => [a[0] + i * step, a[1] + j * step];
    const open = [{ i: 0, j: 0, g: 0, f: dist(a, b), from: null }], best = new Map([[key(0, 0), 0]]);
    let tried = 0;
    while (open.length && tried++ < most) {
      let lo = 0;
      for (let k = 1; k < open.length; k++) if (open[k].f < open[lo].f) lo = k;
      const node = open.splice(lo, 1)[0], p = at(node.i, node.j);
      if (best.get(key(node.i, node.j)) < node.g) continue;
      if (dist(p, b) <= step * 1.5 && can(p, b, who)) {
        const out = [b];
        for (let n = node; n; n = n.from) out.push(at(n.i, n.j));
        return out.reverse();
      }
      for (const [di, dj] of [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]]) {
        const i = node.i + di, j = node.j + dj, q = at(i, j);
        if (q[0] < box[0] || q[0] > box[2] || q[1] < box[1] || q[1] > box[3]) continue;
        // Off the worked ground costs a little more, so a way keeps to roads and aprons where there are any.
        const g = node.g + dist(p, q) * (WORKED.has(terrain.surfaceAt(q[0], q[1])) ? 1 : 1.35);
        if ((best.get(key(i, j)) ?? Infinity) <= g || !can(p, q, who)) continue;
        best.set(key(i, j), g);
        open.push({ i, j, g, f: g + dist(q, b), from: node });
      }
    }
    return null;
  }

  /** Fewest points that the machine can drive straight between, without leaving worked ground it was on. */
  function pull(points, who) {
    const out = [points[0]];
    for (let i = 0; i < points.length - 1;) {
      let j = points.length - 1, along = 0;
      const partial = [0];
      for (let k = i + 1; k < points.length; k++) partial.push(partial.at(-1) + rough(points[k - 1], points[k]));
      for (; j > i + 1; j--) if (dist(points[i], points[j]) <= 420 && rough(points[i], points[j]) <= partial[j - i] + 4 && can(points[i], points[j], who)) break;
      along += 1;
      out.push(points[j]);
      i = j;
    }
    return out;
  }

  const memo = new Map();
  /**
   * The points to drive from `from` to `to` (without `from`, ending at `to`):
   * by road where the roads help, and round whatever is in the way elsewhere.
   */
  function route(from, to, who, { max = 60, most = 60000, tolerance = 0.75 } = {}) {
    const id = [from, to, who.file, who.loaded ? 1 : 0, tolerance].join();
    if (memo.has(id)) { const kept = memo.get(id); if (kept instanceof Error) throw kept; return kept; }
    try { const made = plan(from, to, who, max, most, tolerance); memo.set(id, made); return made; }
    catch (error) {
      // (a long way thinned to 4 m whose cut corners the machine cannot drive is tried again as drawn)
      if (tolerance < 4) try { const made = plan(from, to, who, max, most, tolerance, false); memo.set(id, made); return made; } catch { /* as before */ }
      memo.set(id, error); throw error;
    }
  }
  /** route(), or null where there is no way. */
  const reach = (from, to, who, options) => { try { return route(from, to, who, options); } catch { return null; } };
  function plan(from, to, who, max, most, tolerance, coarse = true) {
    let points = [from, to];
    // (a long way by road has its turns thinned to 4 m, so that a program that drives it there and back stays
    // inside the engine's 128 steps; a lane is 2.4 m off the crown of a 10 to 14 m road, so the thinned line keeps to it; each leg is tested)
    let way = net.lane(from, to, tolerance);
    if (coarse && way && way.length > 1200 && tolerance < 4) way = net.lane(from, to, 4);
    const direct = dist(from, to);
    if (way && direct >= 60 && dist(from, way.first) + way.length + dist(way.last, to) <= 2.4 * direct + 80) {
      // Along the road in the right-hand lane, moving over where something stands in it.
      const lanes = [];
      let at = from;
      for (const choices of way.points) {
        if (dist(from, choices[1]) < 10 || dist(choices[1], to) < 10) continue;
        const pick = choices.find((p) => clear(p, 3.2) && can(at, p, who)) ?? choices.find((p) => clear(p, 3.2));
        if (!pick) continue;
        lanes.push(pick);
        at = pick;
      }
      points = [from, ...lanes, to];
    }
    // Mend each hop the engine would not drive straight.
    const mended = [points[0]];
    for (let i = 1; i < points.length; i++) {
      const a = mended.at(-1), b = points[i];
      if (can(a, b, who)) { mended.push(b); continue; }
      const t0 = Date.now(), found = search(a, b, who, { most });
      if (process.env.ADF_PROGRAM_DEBUG) console.error('search', who.file, who.loaded ? 'loaded' : '', P2(a), P2(b), found ? found.length + ' points' : 'none', Date.now() - t0, 'ms');
      if (!found) throw new Error(`${V.site}: no way for ${who.file} from ${P2(a)} to ${P2(b)} (on the way ${P2(from)} to ${P2(to)})`);
      mended.push(...found.slice(1));
    }
    const out = pull(mended, who).slice(1).map(P2);
    out[out.length - 1] = P2(to);
    if (out.length > max) throw new Error(`${V.site}: ${out.length} points from ${P2(from)} to ${P2(to)} for ${who.file}, room for ${max}`);
    return out;
  }
  return { can, clear, route, reach, search, terrain, avoid };
}

// ---- The site, as the programs need it -------------------------------------
export function survey(V, terrain) {
  const site = V.site, net = roadNet(V), drive = driver(V, terrain, net);
  const pid = (key) => `season0-${site}-key-${key}`, mid = (key) => `season0-${site}-machine-${key}`;
  const area = (id) => V.areas.find((a) => a.id === id);

  // Charging: a machine stands off the end of a bank, within the engine's five
  // metres of its keep-out. Both ends of each bank: twelve places.
  const banks = V.placements.filter((p) => p.file === 'battery-bank.json').sort((a, b) => (a.key < b.key ? -1 : 1));
  const bankR = modelOf('battery-bank.json').structure_radius_m, slots = [];
  for (const side of [-1, 1]) for (const b of banks) {
    const a = (b.rot_y || 0) * Math.PI / 180, pos = P2(add(b.pos, [Math.cos(a) * side, -Math.sin(a) * side], bankR + 3 + 1.2));
    if (drive.clear(pos, 3, 0.2)) slots.push({ bank: pid(b.key), pos });
  }
  // A slot for a machine: the least used of the four nearest `near` (the charging point at the landing zone
  // for work out there, the banks in town for the rest), or round the town's in turn.
  const used = new Map();
  const slot = (near = null) => {
    const pool = near ? slots.slice().sort((a, b) => dist(a.pos, near) - dist(b.pos, near)).slice(0, 4) : slots.filter((q) => !/battery-lz-/.test(q.bank));
    const pick = (pool.length ? pool : slots).slice().sort((a, b) => (used.get(a) ?? 0) - (used.get(b) ?? 0))[0];
    used.set(pick, (used.get(pick) ?? 0) + 1);
    return pick;
  };
  const bays = (V.marks.find((m) => m.id === 'parking-bays')?.bays ?? []).map(P2);
  // Machines whose job cannot be reached by any drive the engine allows: they stand, and say why.
  const cut = new Map();
  return { V, site, net, terrain, pid, mid, area, slot, slots, bays, cut, rest: new Map(), ...drive };
}

const quiet = [wait(1)];
/** Go and charge when the battery is under `below`, and come back to `back`. */
function chargeIf(S, who, from, back, below = 0.25, { slot = S.slot(), to = 0.95 } = {}) {
  // (the slot asked for, or failing a way to it and back, the next nearest that has one)
  for (const q of [slot, ...S.slots.filter((x) => x !== slot).sort((a, b) => dist(a.pos, slot.pos) - dist(b.pos, slot.pos))]) {
    const there = S.reach(from, q.pos, who), home = there && S.reach(q.pos, back, who);
    if (home) return { kind: 'if', condition: { kind: 'battery_below', fraction: below },
      then: [...go(there), { kind: 'charge', source: q.bank, to_fraction: to }, ...go(home)] };
  }
  throw new Error(`${S.site}: no battery bank ${who.file} can reach from ${P2(from)} and come back from`);
}

// ---- Quarry ----------------------------------------------------------------
// Where the crews cut: 2 m benches. On the floor of a pit big enough to work
// in, otherwise on the ground beside it. Nothing on rock, on the ramp or on
// the pit's own walls.
function benches(S, loadAt, keepOff = null) {
  const { V, terrain } = S, pit = V.quarry.pit, poly = pit.polygon;
  const xs = poly.map((p) => p[0]), zs = poly.map((p) => p[1]);
  const floor = [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
  const wall = (pit.rim_m[0] - pit.floor_m[0]) / 2;
  // All of it soil a blade cuts, and none of it dust: a node of rock is left standing as the bench goes
  // down round it and shuts a Badger in its lane, and on dust a loaded Badger climbs 12 in 100 at most.
  const soilShare = (b) => {
    for (let x = b[0] - 1; x <= b[2] + 1; x += 0.5) for (let z = b[1] - 1; z <= b[3] + 1; z += 0.5) if (!['regolith', 'loose'].includes(terrain.materialAt(x, z))) return 0;
    return 1;
  };
  const out = [];
  let onFloor = (floor[2] - floor[0]) * (floor[3] - floor[1]) >= 600;
  if (onFloor) {
    // Tiles of the floor, a metre in from the foot of the walls, clear of the ramp's foot.
    const nx = Math.ceil((floor[2] - floor[0] - 2) / 19), nz = Math.ceil((floor[3] - floor[1] - 2) / 19);
    const dx = (floor[2] - floor[0] - 2) / nx, dz = (floor[3] - floor[1] - 2) / nz;
    const rampFoot = add(pit.ramp.from, unit(poly[0], poly[1]), pit.depth_m / pit.ramp.grade);
    for (let i = 0; i < nx; i++) for (let j = 0; j < nz; j++) {
      const b = [floor[0] + 1 + i * dx, floor[1] + 1 + j * dz, floor[0] + 1 + (i + 1) * dx - 1, floor[1] + 1 + (j + 1) * dz - 1];
      const c = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
      if (dist(c, rampFoot) < 26 || dist(c, pit.ramp.from) < 30 || soilShare(b) < 0.9) continue;
      out.push({ box: b.map(r2), c });
    }
    out.sort((a, b) => dist(a.c, loadAt) - dist(b.c, loadAt));
    // A floor is no use if a Badger cannot bring a full hopper up out of the pit.
    try { if (out.length) S.route(out[0].c, loadAt, { file: 'excavator.json', loaded: true }); else onFloor = false; } catch { onFloor = false; }
    if (!onFloor) out.length = 0;
  }
  if (!onFloor) {
    // Squares of ground beside the pit: in the quarry area, and where the pit has taken all of
    // that, on the open ground up to 45 m round it, or 90 m. Never on a road, a district or a heap.
    const q = S.area('quarry').polygon, qx = q.map((p) => p[0]), qz = q.map((p) => p[1]);
    const lim = [Math.min(...qx) + 6, Math.min(...qz) + 6, Math.max(...qx) - 6, Math.max(...qz) - 6];
    const keep = [floor[0] - wall - 5, floor[1] - wall - 5, floor[2] + wall + 5, floor[3] + wall + 5];
    const others = V.areas.filter((a) => a.id !== 'quarry');
    const roads = S.net.roads.flatMap((r) => r.points.slice(1).map((b, i) => ({ a: r.points[i], b, r: r.width_m / 2 + 8 })));
    const fits = (b) => {
      const c = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
      if (b[0] < keep[2] && b[2] > keep[0] && b[1] < keep[3] && b[3] > keep[1]) return false;
      if (keepOff && b[0] < keepOff[2] && b[2] > keepOff[0] && b[1] < keepOff[3] && b[3] > keepOff[1]) return false;
      if (dist(c, loadAt) < 24 || dist(c, pit.ramp.from) < 22 || soilShare(b) < 0.9) return false;
      const pts = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], c];
      if (pts.some((p) => others.some((a) => inside(a.polygon, p)) || !S.clear(p, 6) || roads.some((g) => intersectsCircle(g.a, g.b, p[0], p[1], g.r)))) return false;
      return true;
    };
    for (const grow of [0, 45, 90]) {
      const found = [];
      for (let x = lim[0] - grow; x + 18 <= lim[2] + grow; x += 4) for (let z = lim[1] - grow; z + 18 <= lim[3] + grow; z += 4) {
        const b = [x, z, x + 18, z + 18];
        if (fits(b)) found.push({ box: b.map(r2), c: [x + 9, z + 9], outside: grow > 0 });
      }
      // The nearest first, and none within two metres of one already taken.
      found.sort((a, b) => dist(a.c, loadAt) - dist(b.c, loadAt));
      for (const f of found) if (out.length < 12 && !out.some((o) => Math.abs(o.c[0] - f.c[0]) < 20 && Math.abs(o.c[1] - f.c[1]) < 20)) out.push(f);
      // Six benches or more are work for two crews. With four or five those stay, first in the list, and the
      // next ring out adds to them: Korolev had five, and its second crew had cut both of its two down to their
      // floor within three sols and stood with nothing to dig.
      if (out.length >= 6) break;
      if (out.length < 4) out.length = 0;
    }
  }
  return { cuts: out, onFloor, outside: out.length > 0 && out.every((c) => c.outside) };
}

// The part of the run-of-quarry area the heap may grow on: the largest
// rectangle of it that holds today's heap and keeps off the quarry road.
function feedHeap(S) {
  const { V } = S, a = S.area('stockpile-feed').polygon, heap = V.heaps.find((h) => h.area === 'stockpile-feed');
  const road = S.net.road('quarry-road'), roadPts = [];
  for (let i = 1; i < road.points.length; i++) for (let k = 0; k <= 20; k++) roadPts.push([road.points[i - 1][0] + (road.points[i][0] - road.points[i - 1][0]) * k / 20, road.points[i - 1][1] + (road.points[i][1] - road.points[i - 1][1]) * k / 20]);
  const at = (u, v) => [a[0][0] + (a[1][0] - a[0][0]) * u + (a[3][0] - a[0][0]) * v, a[0][1] + (a[1][1] - a[0][1]) * u + (a[3][1] - a[0][1]) * v];
  const lu = dist(a[0], a[1]), lv = dist(a[0], a[3]);
  const uv = (p) => { const du = unit(a[0], a[1]), dv = unit(a[0], a[3]); const q = [p[0] - a[0][0], p[1] - a[0][1]]; return [(q[0] * du[0] + q[1] * du[1]) / lu, (q[0] * dv[0] + q[1] * dv[1]) / lv]; };
  // The heap lies between the road's end and the bins. A lane is kept open past it, on the side today's heap is not.
  const bins = V.placements.filter((p) => p.file === 'feed-bin.json').map((p) => p.pos);
  const binC = [bins.reduce((t, p) => t + p[0], 0) / bins.length, bins.reduce((t, p) => t + p[1], 0) / bins.length];
  {
    const r0 = road.points[0], d = unit(r0, binC), n = right(d), hc = heap?.centre ?? at(0.5, 0.5);
    const side = (hc[0] - r0[0]) * n[0] + (hc[1] - r0[1]) * n[1] > 0 ? -1 : 1, L = dist(r0, binC);
    for (let k = -4; k <= 20; k++) roadPts.push(add(add(r0, d, L * k / 20), n, side * 9));
  }
  const h = heap ? uv(heap.centre) : [0.5, 0.5], blocked = roadPts.map(uv), keepU = (road.width_m / 2 + 1.5) / lu, keepV = (road.width_m / 2 + 1.5) / lv;
  let best = null;
  const N = 20;
  for (let u0 = 0; u0 < N; u0++) for (let u1 = u0 + 4; u1 <= N; u1++) for (let v0 = 0; v0 < N; v0++) for (let v1 = v0 + 4; v1 <= N; v1++) {
    const b = [u0 / N + 0.03, v0 / N + 0.03, u1 / N - 0.03, v1 / N - 0.03];
    if (h[0] < b[0] || h[0] > b[2] || h[1] < b[1] || h[1] > b[3]) continue;
    // A heap is as high as its narrower side lets it be.
    const w = Math.min((b[2] - b[0]) * lu, (b[3] - b[1]) * lv), l = Math.max((b[2] - b[0]) * lu, (b[3] - b[1]) * lv), score = w * w * (l - w / 2);
    if (best && score <= best.score) continue;
    if (blocked.some((p) => p[0] > b[0] - keepU && p[0] < b[2] + keepU && p[1] > b[1] - keepV && p[1] < b[3] + keepV)) continue;
    best = { b, score };
  }
  const b = best.b, polygon = [at(b[0], b[1]), at(b[2], b[1]), at(b[2], b[3]), at(b[0], b[3])].map(P2);
  // Tipped from the side the bins are on: a Mule passes the heap, gives the bin its share and tips the rest.
  const centre = at((b[0] + b[2]) / 2, (b[1] + b[3]) / 2), start = binC;
  const sides = [at(b[0], (b[1] + b[3]) / 2), at(b[2], (b[1] + b[3]) / 2), at((b[0] + b[2]) / 2, b[1]), at((b[0] + b[2]) / 2, b[3])];
  const off = modelOf('hauler.json').radius_m + 1.5;      // where the engine stands a machine that tips at a heap's feed
  const feed = sides.filter((p) => S.clear(add(p, unit(centre, p), off), 3)).sort((p, q) => dist(p, start) - dist(q, start))[0];
  return { polygon, feed: P2(feed), stand: P2(add(P2(feed), unit(centre, feed), off)) };
}

// Where a site has no spoil area, the stock a quarry crew builds beyond the plant's needs goes on
// a heap beside the quarry road: fill for the next aprons. The nearest clear rectangle of soil to
// the road's end, off every area and road, that a loaded Mule can drive to.
function borrowHeap(S, from, cuts) {
  const { V, terrain } = S, who = { file: 'hauler.json', loaded: true };
  const roads = S.net.roads.flatMap((r) => r.points.slice(1).map((b, i) => ({ a: r.points[i], b, r: r.width_m / 2 + 9 })));
  const ok = (p) => !V.areas.some((a) => inside(a.polygon, p)) && S.clear(p, 8) && !roads.some((g) => intersectsCircle(g.a, g.b, p[0], p[1], g.r)) &&
    ['regolith', 'dust', 'loose'].includes(terrain.materialAt(p[0], p[1])) && !cuts.some((c) => p[0] > c.box[0] - 4 && p[0] < c.box[2] + 4 && p[1] > c.box[1] - 4 && p[1] < c.box[3] + 4);
  // A place the pit lies in the way of is a long way round: those last.
  const pit = V.quarry.pit.polygon, px = pit.map((p) => p[0]), pz = pit.map((p) => p[1]);
  const hole = [Math.min(...px) - 8, Math.min(...pz) - 8, Math.max(...px) + 8, Math.max(...pz) + 8];
  const pitBetween = (c) => { for (let i = 0; i <= 40; i++) { const x = from[0] + (c[0] - from[0]) * i / 40, z = from[1] + (c[1] - from[1]) * i / 40; if (x > hole[0] && x < hole[2] && z > hole[1] && z < hole[3]) return true; } return false; };
  const found = [];
  for (let dx = -180; dx <= 180; dx += 10) for (let dz = -180; dz <= 180; dz += 10) {
    for (const [w, d] of [[56, 40], [40, 56]]) {
      const c = [from[0] + dx, from[1] + dz], pts = [];
      for (let i = -1; i <= 1; i += 0.5) for (let j = -1; j <= 1; j += 0.5) pts.push([c[0] + i * w / 2, c[1] + j * d / 2]);
      if (!pts.every(ok)) continue;
      const hs = pts.map((q) => terrain.heightAt(q[0], q[1]));
      if (Math.max(...hs) - Math.min(...hs) > 2.5) continue;
      found.push({ c, w, d, far: dist(c, from) + (pitBetween(c) ? 1000 : 0) });
    }
  }
  found.sort((a, b) => a.far - b.far);
  for (const { c, w, d } of found.slice(0, 24)) {
    const polygon = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => P2([c[0] + i * w / 2, c[1] + j * d / 2]));
    // Fed from the middle of the side nearest the road's end.
    const sides = [[0, -1], [0, 1], [-1, 0], [1, 0]].map(([i, j]) => [c[0] + i * w / 2, c[1] + j * d / 2]).sort((a, b) => dist(a, from) - dist(b, from));
    const feed = P2(sides[0]), stand = P2(add(feed, unit(c, feed), modelOf('hauler.json').radius_m + 1.5));
    const there = S.clear(stand, 3) && S.reach(from, stand, who, { most: 30000 }), back = there && S.reach(stand, from, who, { most: 30000 });
    if (process.env.ADF_PROGRAM_DEBUG) console.error('borrow heap at', P2(c), w, d, 'stand', stand, 'clear', S.clear(stand, 3), 'there', !!there, 'back', !!back);
    if (back) return { polygon, feed, stand };
  }
  if (process.env.ADF_PROGRAM_DEBUG) console.error('borrow heap: none of', found.length);
  return null;
}

function quarry(S, out) {
  const { V, net } = S, road = net.road('quarry-road').points, along = unit(road.at(-2), road.at(-1)), side = right(along);
  // The road's working end: the last of it that is road (it may be drawn on into the pit).
  let end = road.at(-1);
  for (let back = 0; back < dist(road.at(-2), road.at(-1)) - 20; back++) {
    end = add(road.at(-1), along, -back);
    if ([0, 3, 6].every((d) => S.terrain.surfaceAt(...add(end, along, -d)) === 'road') && S.terrain.surfaceAt(...add(end, along, 1)) === 'road') break;
  }
  end = add(end, along, -2);
  const { cuts, onFloor, outside } = benches(S, end), heap = feedHeap(S);
  const bins = V.placements.filter((p) => p.file === 'feed-bin.json');
  const binR = modelOf('feed-bin.json').structure_radius_m, mule = modelOf('hauler.json');
  // From here on nothing is routed across a bench, or across ground a heap will come to lie on.
  for (const cut of cuts) S.avoid.push([cut.box[0] - 6, cut.box[1] - 6, cut.box[2] + 6, cut.box[3] + 6]);
  const footprint = (polygon, margin) => [Math.min(...polygon.map((p) => p[0])) - margin, Math.min(...polygon.map((p) => p[1])) - margin, Math.max(...polygon.map((p) => p[0])) + margin, Math.max(...polygon.map((p) => p[1])) + margin];
  S.avoid.push(footprint(heap.polygon, 0.5));
  // ... or across the plants' tailings, which a fill crew digs back down in 2 m lifts (the box fillCrews itself keeps
  // off afterwards). Korolev's first Mule was routed over them: a day's cuts later a leg of its loop was a bank, and
  // it stopped there with no_path.
  const tailings = S.area('stockpile-tailings');
  if (tailings) S.avoid.push(footprint(tailings.polygon, -2));
  const heapBox = footprint(heap.polygon, 4);            // a Mule at a bin stands clear of the heap as well
  const area = S.area('stockpile-spoil');
  let spoil = null;
  if (area) {
    // Tipped from the middle of the spoil area's side nearest the quarry road, a Mule's length out.
    const poly = area.polygon.map(P2), c = [poly.reduce((a, p) => a + p[0], 0) / poly.length, poly.reduce((a, p) => a + p[1], 0) / poly.length];
    const sides = poly.map((p, i) => [(p[0] + poly[(i + 1) % poly.length][0]) / 2, (p[1] + poly[(i + 1) % poly.length][1]) / 2]).sort((a, b) => dist(a, end) - dist(b, end));
    for (const feed of sides) {
      const stand = P2(add(feed, unit(c, feed), mule.radius_m + 1.5));
      if (S.clear(stand, 3) && S.reach(heap.stand, stand, { file: 'hauler.json', loaded: true }, { most: 20000 })) { spoil = { polygon: poly, height_m: 3, feed: P2(feed), stand }; break; }
    }
  }
  const borrow = spoil ? null : borrowHeap(S, heap.stand, cuts);
  const badger = { file: 'excavator.json', loaded: true }, hauler = { file: 'hauler.json', loaded: true };
  const teams = [0, 1].map((k) => {
    // The Mule waits on the left of the road's end, the Badger pulls up beside it on the right.
    const base = add(end, along, -3 - 14 * k);
    const muleAt = P2(add(base, side, -2.7)), badgerAt = P2(add(base, side, 3.5));
    const bin = bins[k % bins.length];
    // Beside the bin, within reach of it and clear of the plant, on the side the quarry road comes in.
    const reach = binR + mule.radius_m + 0.7;
    const stand = Array.from({ length: 32 }, (_, i) => add(bin.pos, [Math.cos(i * Math.PI / 16), Math.sin(i * Math.PI / 16)], reach))
      .filter((p) => S.clear(p, mule.radius_m, 0.5) && V.areas.some((a) => a.kind === 'district' && inside(a.polygon, p)) && !(p[0] > heapBox[0] && p[0] < heapBox[2] && p[1] > heapBox[1] && p[1] < heapBox[3]))
      .sort((p, q) => dist(p, road[0]) - dist(q, road[0]))[k && bins.length === 1 ? 2 : 0];
    return { k, muleAt, badgerAt, bin, binStand: P2(stand), cuts: cuts.filter((_, i) => i % 2 === k).slice(0, 6) };
  });
  for (const team of teams) {
    const { k } = team, digger = `excavator-${k + 1}`, haul = `hauler-${k + 1}`;
    if (!V.machines.some((m) => m.key === digger) || !V.machines.some((m) => m.key === haul) || !team.cuts.length) continue;
    // (No entry side is named: the engine takes the lowest, so that a loaded Badger comes out downhill or level.
    // Named toward the loading point instead, a Badger was left in its cut within the hour on this ground.)
    const digs = team.cuts.map((cut, i) => ({ kind: 'dig', from: [cut.box[0], cut.box[1]], to: [cut.box[2], cut.box[3]], depth_m: 2, on_full: 'next',
      // With every bench down to its floor there is nothing more to cut: look again in half an hour. The same when
      // the last of them is refused for any reason (the engine refuses a cut a loaded Badger could not drive out of,
      // no_exit): were that a second's wait, a round of refusals would follow another in one forecast, and the
      // sixteenth fallback stops the program for good.
      on: Object.fromEntries(['nothing_to_dig', 'dig_blocked', 'no_path', 'no_exit'].map((why) => [why, i === team.cuts.length - 1 ? [wait(1800)] : quiet])) }));
    out.set(digger, {
      pos: P2(team.cuts[0].c), heading: 0, battery: 0.55 + 0.3 * k,
      job: `Quarry: cut the 2 m bench${team.cuts.length > 1 ? 'es' : ''} ${onFloor ? 'on the pit floor' : outside ? 'on the open ground beside the pit (the pit fills its area, and no loaded machine can climb out of it)' : 'beside the pit'} a pass at a time, drive out to the road's end and give each hopper to the Mule waiting there; charge at a battery bank when low.`,
      program: forever([
        chargeIf(S, badger, team.badgerAt, team.badgerAt),
        digs[0],
        ...digs.slice(1).map((step) => ({ kind: 'if', condition: { kind: 'hopper_empty' }, then: [step] })),
        { kind: 'go_to', pos: team.badgerAt, on: { no_path: wayOut(S, digger, team.cuts.map((cut) => cut.box), team.badgerAt) } },
        { kind: 'transfer', to: S.mid(haul), seconds: 1800, on: { no_receiver: quiet } },
      ]),
    });
    const toBin = S.route(team.muleAt, team.binStand, hauler), toLoad = S.route(team.binStand, team.muleAt, hauler);
    const adrift = ADRIFT[V.site]?.[haul];
    // With nowhere left to tip, back to the bin: each round of the loop gives it what it has room for.
    const atBin = [...go(S.route(heap.stand, team.binStand, hauler).slice(-1)), wait(1800)];
    // The second heap is a drive away: there by points that keep off the benches, and back to the bin.
    const far = spoil ?? (borrow && { ...borrow, height_m: 6 });
    if (far && !k) S.avoid.push(footprint(far.polygon, 0.5));
    // (With the spoil heaps full too, the Mule waits at its bin: the fill crews take the spoil heap back down and
    // haul it to the landing zone's fill stock, so it seldom is. See fillCrews.)
    const overflow = far ? [...go(S.route(heap.stand, far.stand, hauler)),
      { kind: 'stockpile', polygon: far.polygon, height_m: far.height_m, feed: far.feed, on: { dump_full: [wait(1800)], no_path: quiet } },
      ...go(S.route(far.stand, team.binStand, hauler))] : atBin;
    // The second Mule starts part of the way down the road with the first's load on its mind.
    out.set(haul, {
      pos: k ? P2(toLoad[Math.max(0, toLoad.length - 2)]) : team.muleAt, heading: 0, battery: 0.7 - 0.25 * k,
      job: `Haul loop: stand at the quarry road's end to be loaded by the Badger, carry the load down the quarry road to feed bin ${team.bin.key.slice(-1)}, give the bin what it has room for and tip the rest on the run-of-quarry heap${spoil ? ' (then on the spoil heaps)' : borrow ? ' (then on a borrow heap beside the quarry, fill for the next aprons)' : ''}; with the heaps full, stand at the bin and feed it as it empties.`,
      program: forever([
        chargeIf(S, hauler, team.binStand, team.binStand),
        // (A leg of the way up that the engine cannot drive from where the Mule is, is passed over, and the last is
        // its place itself: a Mule given this loop anywhere near, as Korolev's first was, stopped beside the
        // tailings, finds its own way there. Without it one no_path ended its orders for good.)
        { kind: 'if', condition: { kind: 'hopper_empty' }, then: [...go(toLoad).map((step, i) => ({ ...step, on: { no_path: !i && adrift ? [{ kind: 'go_to', pos: adrift }] : quiet } })),
          { kind: 'load', seconds: 3600 }, ...go(toBin)] },
        { kind: 'go_to', pos: team.binStand },
        { kind: 'transfer', to: S.pid(team.bin.key), seconds: 60, on: { no_receiver: quiet } },
        // Two lifts over what lies there today: higher, and its flanks would run out over the road beside it.
        { kind: 'stockpile', polygon: heap.polygon, height_m: 2, feed: heap.feed, on: { dump_full: overflow, no_path: quiet } },
      ]),
    });
  }
  if (borrow) V.quarry.borrow_heap = { polygon: borrow.polygon, feed: borrow.feed, height_m: 6, note: 'stock dug beyond the plants\' needs: fill for the next aprons (an engine stockpile; nothing lies here on the opening day)' };
  return { teams, heap, cuts, onFloor, outside, borrow };
}

function inside(polygon, p) {
  let hit = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) hit = !hit;
  }
  return hit;
}

// ---- The fill stock and its crews -----------------------------------------
// The landing zone's fill stock (an area of the layout): tipped from the middle of its side nearest the
// zone's gate, a Mule's length out.
const stocks = new WeakMap();
function fillStock(S) {
  if (stocks.has(S)) return stocks.get(S);
  const a = S.area('fill-stock');
  let found = null;
  if (a) {
    const poly = a.polygon.map(P2), c = [poly.reduce((t, p) => t + p[0], 0) / poly.length, poly.reduce((t, p) => t + p[1], 0) / poly.length];
    const sides = poly.map((p, i) => [(p[0] + poly[(i + 1) % poly.length][0]) / 2, (p[1] + poly[(i + 1) % poly.length][1]) / 2]).sort((p, q) => dist(p, S.V.landing.gate) - dist(q, S.V.landing.gate));
    for (const feed of sides) {
      const stand = P2(add(feed, unit(c, feed), modelOf('hauler.json').radius_m + 1.5));
      if (S.clear(stand, 3)) { found = { polygon: poly, height_m: a.height_m ?? 4, feed: P2(feed), stand, c }; break; }
    }
  }
  stocks.set(S, found);
  return found;
}

/**
 * The spare Badgers and Mules: two crews that take soil back off the quarry's heaps (the spoil heap, and the
 * plants' dry tailings) and haul it out to the fill stock, so that the quarry crews always have somewhere to
 * tip and the fill the zone still needs is there when it is wanted. A Badger digs the heap in 2 m lifts and
 * gives a load to each of its two Mules in turn; a Mule runs the loop heap - stock - heap.
 */
function fillCrews(S, out) {
  const { V } = S, stock = fillStock(S);
  if (!stock) return;
  const badger = { file: 'excavator.json', loaded: true }, hauler = { file: 'hauler.json', loaded: true };
  const names = { 'stockpile-spoil': 'the spoil heap', 'stockpile-tailings': 'the plants\' dry tailings', 'stockpile-feed': 'the run-of-quarry heap' };
  const taken = new Set();
  [['stockpile-spoil', 'stockpile-feed'], ['stockpile-tailings', 'stockpile-feed']].forEach((choices, k) => {
    const digger = `excavator-${5 + k}`, mules = [`hauler-${3 + 2 * k}`, `hauler-${4 + 2 * k}`];
    if (!V.machines.some((m) => m.key === digger) || !mules.every((m) => V.machines.some((x) => x.key === m))) return;
    // (the first heap of its choices it can work and haul from; the run-of-quarry heap if the other cannot be)
    let why = 'no heap';
    for (const id of choices) {
      const a = S.area(id);
      if (!a || taken.has(id)) continue;
      try { crewAt(a, names[id], digger, mules, k); taken.add(id); why = null; break; } catch (error) {
        for (const m of [digger, ...mules]) out.delete(m);
        why = `${names[id]}: ${error.message.replace(/^\w+: /, '')}`;
        if (process.env.ADF_PROGRAM_DEBUG) console.error('fill crew', id, error.message);
      }
    }
    if (why) for (const m of [digger, ...mules]) S.cut.set(m, { pos: null, job: `Spare: in its depot bay; no fill crew can work (${why}).` });
  });
  function crewAt(a, name, digger, mules, k) {
    const poly = a.polygon, xs = poly.map((p) => p[0]), zs = poly.map((p) => p[1]);
    const box = [Math.min(...xs) + 3, Math.min(...zs) + 3, Math.max(...xs) - 3, Math.max(...zs) - 3].map(r2);
    const c = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
    // The loading point: on a road near the heap (a loaded Mule climbs 5 in 100 at most on dust, so it is loaded
    // on graded ground, as the quarry crews' are at the quarry road's end); the Badger brings each load out to it.
    // Both Mules' places there must be reachable from the stock and back, by the same thinned roads they will use.
    let load = null, muleAt = null;
    // (and off the heap: Jezero's first crew loaded at a road node inside the box it digs, and ten hours of cuts
    // later its first Mule could not get back to its place, and stopped no_path)
    const off = (q) => q[0] < box[0] - 4 || q[0] > box[2] + 4 || q[1] < box[1] - 4 || q[1] > box[3] + 4;
    const ok = (q) => off(q) && S.clear(q, 3) && S.reach(q, stock.stand, hauler, { max: 57 }) && S.reach(stock.stand, q, hauler, { max: 57 });
    const nodes = S.net.nodes.map((n) => n.p).filter((q) => dist(q, c) < 160 && S.clear(q, 6)).sort((p, q) => dist(p, c) - dist(q, c));
    for (const p of nodes.slice(0, 12)) {
      const next = S.net.nodes.map((n) => n.p).filter((q) => dist(q, p) > 10 && dist(q, p) < 14)[0];
      const places = next && [P2(p), P2(next)].every(ok) ? [P2(p), P2(next)] : null;
      if (process.env.ADF_PROGRAM_DEBUG) console.error('fill load point', P2(p), places ? 'ok' : 'no');
      if (places) { load = p; muleAt = places; break; }
    }
    if (!load) throw new Error(`no loading point from which a loaded Mule can reach the fill stock and come back`);
    const dir = unit(c, load), badgerAt = P2(add(load, dir, -1));
    // The heap in squares of at most 18 m (an engine dig is 20 m across at most), the four nearest the loading point.
    const tiles = [];
    const nx = Math.max(1, Math.ceil((box[2] - box[0]) / 18)), nz = Math.max(1, Math.ceil((box[3] - box[1]) / 18));
    for (let i = 0; i < nx; i++) for (let j = 0; j < nz; j++) {
      const t = [box[0] + (box[2] - box[0]) * i / nx, box[1] + (box[3] - box[1]) * j / nz, box[0] + (box[2] - box[0]) * (i + 1) / nx, box[1] + (box[3] - box[1]) * (j + 1) / nz].map(r2);
      tiles.push({ t, c: [(t[0] + t[2]) / 2, (t[1] + t[3]) / 2] });
    }
    tiles.sort((p, q) => dist(p.c, load) - dist(q.c, load));
    const digs = tiles.slice(0, 4).map(({ t }, i, all) => ({ kind: 'dig', from: [t[0], t[1]], to: [t[2], t[3]], depth_m: 2, on_full: 'next',
      on: Object.fromEntries(['nothing_to_dig', 'dig_blocked', 'no_path', 'no_exit'].map((why) => [why, i === all.length - 1 ? [wait(1800)] : quiet])) }));
    const dig = [digs[0], ...digs.slice(1).map((step) => ({ kind: 'if', condition: { kind: 'hopper_empty' }, then: [step] }))];
    // The Badger pulls up beside the Mule it is loading. The Mules' places are 10 to 14 m apart and a transfer
    // reaches 7.3 m (both hulls and 1.5 m): from the first Mule's side the second was never in reach, and every
    // second hopper waited out its half hour.
    const beside = muleAt.map((q) => P2(add(q, dir, -1)));
    const give = (i) => [...dig, { kind: 'go_to', pos: beside[i], on: { no_path: i ? quiet : wayOut(S, digger, tiles.slice(0, 4).map(({ t }) => t), beside[i]) } },
      { kind: 'transfer', to: S.mid(mules[i]), seconds: 1800, on: { no_receiver: quiet } }];
    out.set(digger, { pos: badgerAt, heading: 0, battery: 0.8 - 0.2 * k,
      job: `Fill crew: dig ${name} back down in 2 m lifts and load its two Mules in turn, which haul it out to the landing zone's fill stock; charge at a battery bank when low.`,
      program: forever([chargeIf(S, badger, badgerAt, badgerAt), ...give(0), ...give(1)]) });
    mules.forEach((m, i) => {
      // (a long haul by road, its turns thinned to 2.5 m so that the loop stays inside a program's 128 steps)
      const there = S.route(muleAt[i], stock.stand, hauler, { max: 57 }), home = S.route(stock.stand, muleAt[i], hauler, { max: 57 });
      // Give the Jezero tailings crew's first Mule another haul before it
      // leaves its loading point to charge.
      const reserve = S.site === 'jezero' && m === 'hauler-5' ? 0.45 : 0.5;
      out.set(m, { pos: i ? stock.stand : muleAt[i], heading: 0, battery: 0.9 - 0.3 * i,
        job: `Fill crew: loaded by the Badger at ${name}, haul out to the landing zone's fill stock (fill for the zone's berms, aprons and the fleet field's pads), tip, come back; charge at the nearest battery bank when low.`,
        // (it charges, when low, at the bank nearest its loading place, empty, before it is loaded)
        program: null });
      // The last drive to its place has a fallback where the program has room for one (a step): with none, a
      // no_path there ended a Mule's orders for good.
      const loop = (on) => forever([chargeIf(S, { file: 'hauler.json' }, muleAt[i], muleAt[i], reserve, { slot: S.slot(muleAt[i]) }),
        { kind: 'if', condition: { kind: 'hopper_empty' }, then: [{ kind: 'go_to', pos: muleAt[i], ...on }, { kind: 'load', seconds: 3600 }] },
        ...go(there), { kind: 'stockpile', polygon: stock.polygon, height_m: stock.height_m, feed: stock.feed, on: { dump_full: [wait(1800)], no_path: quiet } }, ...go(home)]);
      out.get(m).program = validateProgram(loop({ on: { no_path: [wait(60)] } })) ? loop({}) : loop({ on: { no_path: [wait(60)] } });
      const error = validateProgram(out.get(m).program);
      if (error) throw new Error(`${m}'s loop is too long for a program (${error})`);
    });
    // From here on nothing else is routed across the heap being dug.
    S.avoid.push([box[0] - 1, box[1] - 1, box[2] + 1, box[3] + 1]);
  }
  // The two spare graders stay in their depot bays. They used to spread what the Mules tip at the stock, strip by
  // strip. But the Mules tip through the stock's stacker (`stockpile`): the soil lands as cones on a grid of heads
  // 4 m apart all over the footprint, in lifts of a metre, from the far end forward. A grader working in that
  // footprint is not tipped on, but it is tipped round: late in the first sol both stood at the east end of a strip
  // with a cone at each axle and in every lane beside them, and could neither drive nor grade a way out (stopped
  // no_path). The stacker spreads the stock itself; nothing may work or wait inside a footprint that is being stacked.
  for (const key of ['grader-4', 'grader-5']) {
    if (V.machines.some((m) => m.key === key)) S.rest.set(key, 'In a depot bay, no orders: the fill stock is spread by its own stacker as the Mules tip, and a machine working inside a footprint that is being stacked gets boxed in by the cones.');
  }
}

// ---- Pads ------------------------------------------------------------------
// The pad being built and the planned pads nearest it, in the order they will be taken.
function padOrder(V) {
  const todo = V.landing.pads.filter((p) => p.status !== 'built');
  const A = todo.find((p) => p.status === 'partial') ?? todo[0];
  return A ? [A, ...todo.filter((p) => p !== A).sort((p, q) => dist(p.pos, A.pos) - dist(q.pos, A.pos))] : [];
}

// A paver's round: heat its row until the battery is at its reserve, drive to
// a bank, charge, drive back. The round is the same list for every paver; each
// starts at a different place in it so that they are spread round it.
function pavers(S, out) {
  const { V } = S, keys = V.machines.filter((m) => m.file === 'paver.json').map((m) => m.key);
  const [A, ...rest] = padOrder(V);
  if (!A || !keys.length) return {};
  const who = { file: 'paver.json' }, half = A.side_m / 2, lanes = 8, width = r2(A.side_m / lanes);
  // A part-built pad is slab from one edge (the terrain says which); a strip runs from that edge to the far one,
  // so each paver takes up its strip where the slab ends.
  const slabAt = (pad, d) => S.terrain.surfaceAt(pad.pos[0] + d[0] * half * 0.8, pad.pos[1] + d[1] * half * 0.8) === 'slab';
  const run = [[1, 0], [-1, 0], [0, 1], [0, -1]].find((d) => slabAt(A, [-d[0], -d[1]]) && !slabAt(A, d)) ?? [1, 0];
  const strip = (pad, lane, reversed) => {
    const across = (lane + 0.5) * width - half, side = right(run);
    const near = P2(add(add(pad.pos, run, -half), side, across)), far = P2(add(add(pad.pos, run, half), side, across));
    return { kind: 'sinter', from: reversed ? far : near, to: reversed ? near : far, width_m: width, thickness_m: A.slab_m };
  };
  // Where a pad is come to and left from: just off the middle of the edge nearest the road.
  const gateOf = (pad, toward) => {
    const sides = [[0, -1], [0, 1], [-1, 0], [1, 0]].map((d) => add(pad.pos, d, half + 5)).filter((p) => S.clear(p, 3));
    return P2(sides.sort((p, q) => dist(p, toward) - dist(q, toward))[0]);
  };
  // The charging slots a paver can drive to from the pad and back, nearest the pad first (one end of a bank may
  // be the way in where the other is not).
  const gateA = gateOf(A, S.slot(A.pos).pos);
  // (and whose round, both ways, fits a program with the strips: 90 points at most)
  const good = S.slots.slice().sort((a, b) => dist(a.pos, A.pos) - dist(b.pos, A.pos)).slice(0, 8).filter((q) => { const i = S.reach(gateA, q.pos, who), o = i && S.reach(q.pos, gateA, who); return o && i.length + o.length <= 90; });
  if (!good.length) {
    for (const key of keys.filter((k) => !V.machines.find((m) => m.key === k).parked)) S.cut.set(key, { pos: null, job: `Stands at ${A.key} with no orders: there is no way a paver can drive from the pad to a battery bank and back, and nothing else can charge it.` });
    return { A };
  }
  const slot0 = good[0];
  let nextGood = 0;
  const paverSlot = () => good[nextGood++ % good.length];
  // The next pad is the nearest planned one that can be driven to from this one (some stand across a scarp).
  let B = null, gateB, ab, ba;
  for (const pad of rest.slice(0, 5)) {
    gateB = gateOf(pad, A.pos);
    ab = S.reach(gateA, gateB, who, { most: 12000 });
    ba = ab && S.reach(gateB, gateA, who, { most: 12000 });
    if (ba) { B = pad; break; }
  }
  const share = A.status === 'partial' ? A.done ?? 0 : 0;
  // Four pavers work the pad at once, on alternate strips (a paver's bite reaches its neighbour's strip, so two
  // side by side wait on each other) and between them they draw 2.4 MW of the landing zone's 3 MW trunk. The
  // rest take their shifts in turn: in a depot bay, charging, until one of the four comes in.
  const shift = 4, working = keys.slice(0, shift);
  for (const key of keys.slice(shift)) S.rest.set(key, `In a depot bay, charging, until its shift: four pavers work ${A.key} at once, on alternate strips (side by side they wait on each other's bites), drawing 2.4 MW of the landing zone's 3 MW trunk.`);
  working.forEach((key, i) => {
    const lane = [0, 2, 4, 6][i] ?? i, reversed = false, slot = paverSlot();
    const a = strip(A, lane, reversed), b = B && strip(B, lane, reversed);
    const row = reversed ? a.from : P2(add(a.from, run, share * A.side_m + 0.25));
    const inward = S.route(gateA, slot.pos, who), outward = S.route(slot.pos, gateA, who);
    if (process.env.ADF_PROGRAM_DEBUG) console.error(key, 'in', inward.length, 'out', outward.length, 'ab', ab?.length, JSON.stringify(inward));
    const work = { ...a, on: { no_charge: quiet, dig_blocked: quiet, no_path: quiet,
      paved: B ? [...go(ab), { ...b, on: { no_charge: quiet, paved: [wait(3600)], dig_blocked: [wait(60)], no_path: [wait(60)] } }, ...go(ba)] : [wait(3600)] } };
    const round = [work, ...go([gateA]), ...go(inward), { kind: 'charge', source: slot.bank, to_fraction: 1 }, ...go(outward)];
    // Its place in the round, by how far through it the paver is: at the pad with part of a battery,
    // on the way in with the reserve, at the bank part charged, on the way out full.
    const f = (i * 3 % working.length) / working.length;
    let at, pos, battery;
    if (f < 0.2) { at = 0; pos = row; battery = 1 - 0.85 * f / 0.2; }
    else if (f < 0.5) { const k = Math.min(inward.length - 2, Math.floor((f - 0.2) / 0.3 * (inward.length - 1))); at = 2 + k + 1; pos = inward[k]; battery = 0.1; }
    else if (f < 0.7) { at = 2 + inward.length; pos = slot.pos; battery = 0.1 + 0.85 * (f - 0.5) / 0.2; }
    else { const k = Math.min(outward.length - 2, Math.floor((f - 0.7) / 0.3 * (outward.length - 1))); at = 2 + inward.length + 1 + k + 1; pos = outward[k]; battery = 0.99; }
    out.set(key, {
      pos: P2(pos), heading: 0, battery: r2(battery),
      job: `Sinter ${A.key}${B ? ', then ' + B.key : ''}: its own ${width} m strip, 14 cm thick, a row at a time from its battery; with the battery at its reserve drive the track and the roads to a battery bank in town, charge, and come back to the row.`,
      program: forever([...round.slice(at), ...round.slice(0, at)]),
    });
  });
  return { A, B, width, gateA, gateB };
}

// ---- Grading ---------------------------------------------------------------
// Graders trim the squares the pavers will come to next; the two Badgers at
// the fleet field level aprons at reserved spots near them. A unit is one
// strip, worked until it is on its plane; what the blade cannot place goes on
// a pile beside it. A crew does its units in turn and drives home.
function grading(S, out, paving) {
  const { V } = S, [A, ...pads] = padOrder(V);
  if (!A) return;
  const taken = new Set(V.landing.pads.map((p) => p.pos.join()));
  const spots = V.landing.fleet_spots.filter((s) => !taken.has(s.join())).sort((a, b) => dist(a, A.pos) - dist(b, A.pos));
  const unitOf = (u) => {
    const from = [r2(u.c[0] - u.side / 2), r2(u.c[1])], to = [r2(u.c[0] + u.side / 2), r2(u.c[1])];
    const pile = { kind: 'dump', pos: [r2(u.c[0]), r2(u.c[1] + u.side / 2 + 12)], radius_m: 8 };
    return { kind: 'repeat', times: 4, steps: [{ kind: 'grade', from, to, width_m: Math.min(40, u.side), tolerance_m: u.tolerance,
      on: { full: [pile], no_soil: quiet, at_grade: quiet, dig_blocked: quiet, no_path: quiet } }] };
  };
  // Each unit is come to at its west end.
  const stand = (u) => P2([u.c[0] - u.side / 2 - 7, u.c[1]]);
  // Soil a blade can work, and ground a machine can stand on round it.
  const workable = (u) => {
    let n = 0, soil = 0;
    for (let x = -u.side / 2; x <= u.side / 2; x += 4) for (let z = -u.side / 2; z <= u.side / 2; z += 4) { n++; if (['regolith', 'dust', 'loose', 'graded'].includes(S.terrain.materialAt(u.c[0] + x, u.c[1] + z))) soil++; }
    return soil / n > 0.85 && S.clear(stand(u), 3) && S.clear(u.c, u.side / 2 + 3);
  };
  const free = { pads: pads.filter((p) => p !== paving.B).map((p) => ({ c: p.pos, side: p.side_m, tolerance: 0.05, name: p.key })).filter(workable),
    spots: spots.slice(0, 24).map((c) => ({ c, side: 40, tolerance: 0.1 })).filter(workable) };
  if (paving.B) free.pads.unshift({ c: paving.B.pos, side: paving.B.side_m, tolerance: 0.05, name: paving.B.key });
  // One square a machine. Trimming 36 m of real ground to 5 cm takes a grader many hours and more than
  // one battery, so the square is worked in a loop: charge when low, work it, until nothing changes;
  // then in to a bank and home, its job done.
  const crew = (key, file, pool, what, bay) => {
    if (!V.machines.some((m) => m.key === key)) return;
    const who = { file, loaded: true }, home = S.bays[bay] ?? S.bays.at(-1);
    // (Three squares are tried: where the first three cannot be reached, none can. For each, the charging slots
    // nearest it in turn.)
    for (let tries = 0; pool.length && tries < 3; tries++) {
      const u = pool.shift(), at = stand(u);
      let slot = null, inward = null, outward = null, last = null;
      for (const q of S.slots.slice().sort((a, b) => dist(a.pos, at) - dist(b.pos, at)).slice(0, 6)) {
        inward = S.reach(at, q.pos, who); outward = inward && S.reach(q.pos, at, who); last = outward && S.reach(q.pos, home, who);
        if (last) { slot = q; break; }
      }
      if (!last) continue;
      // What the blade cannot place goes on a pile beside the square, and what it lacks is cut from beside the pile.
      // (A fallback that only waits must wait two minutes: the engine stops a program that falls back sixteen times in one plan.)
      const idle = [wait(120)], px = r2(u.c[0]), pz = r2(u.c[1] + u.side / 2 + 12);
      const pile = { kind: 'dump', pos: [px, pz], radius_m: 8, on: { dump_full: idle, no_path: idle } };
      const borrow = { kind: 'dig', from: [px - 8, pz + 9], to: [px + 8, pz + 21], depth_m: 0.4, on_full: 'next', on: { nothing_to_dig: idle, dig_blocked: idle, no_path: idle, no_exit: idle } };
      const work = { kind: 'grade', from: [r2(u.c[0] - u.side / 2), r2(u.c[1])], to: [r2(u.c[0] + u.side / 2), r2(u.c[1])], width_m: Math.min(40, u.side), tolerance_m: u.tolerance,
        on: { full: [pile], no_soil: [borrow], dig_blocked: idle, no_path: idle } };
      const trip = [{ kind: 'go_to', pos: at, on: { no_path: idle } }, ...go(inward), { kind: 'charge', source: slot.bank, to_fraction: 0.95 }, ...go(outward)];
      // The loop ends when the engine finds the square on its plane (`at_grade`): the machine stops there, its job done.
      const program = [{ kind: 'repeat', times: 600, steps: [{ kind: 'if', condition: { kind: 'battery_below', fraction: 0.3 }, then: trip }, work] }];
      void last;
      out.set(key, { pos: at, heading: 0, battery: 0.9, job: what(u) + ', the surplus on a pile beside it and what it lacks cut from beside the pile, in to a battery bank when low; it stops by the square when the engine finds it on its plane.', program });
      return;
    }
    S.cut.set(key, { pos: null, job: 'Stands with no orders: no square of the fleet field can be driven to and from a battery bank (the landing-zone road is broken by steps and banks).' });
  };
  V.machines.filter((m) => m.file === 'grader.json').map((m) => m.key).slice(0, 3).forEach((key, i) => crew(key, 'grader.json', free.pads,
    (u) => `Grade ${u.name} ahead of the pavers: the 36 m square cut and filled to its plane within 5 cm`, 14 + i));
  ['excavator-3', 'excavator-4'].forEach((key, i) => crew(key, 'excavator.json', free.spots,
    () => 'Fleet field: level a 40 m apron at a reserved spot, cut and fill within 10 cm', 17 + i));
}

// ---- Cargo, patrols ----------------------------------------------------------
function carriers(S, out) {
  const { V } = S, slots = V.marks.find((m) => m.id === 'laydown-grid')?.slots ?? [];
  const used = V.placements.filter((p) => p.file === 'pallet-stack.json').length;
  const free = slots.slice(used), who = { file: 'carrier.json' };
  V.machines.filter((m) => m.file === 'carrier.json' && m.ship).forEach((m, i) => {
    // Where tools/base/works2.mjs stands a carrier: 15 m out from the drop, on the ship's door side.
    const ship = V.landing.ships.find((s) => s.placement === m.ship), h = ship.heading_deg * Math.PI / 180;
    // (a second carrier at the same ship waits its turn 14 m to the side)
    const second = V.machines.filter((x) => x.file === 'carrier.json' && x.ship === m.ship).indexOf(m) > 0;
    const at = P2(add(add(ship.pos, [Math.cos(h), -Math.sin(h)], 9.3 + 15), [Math.sin(h), Math.cos(h)], second ? 14 : 0));
    // To the cargo yard in town; where that round is too long for one program (Korolev's zone is 3.5 km of
    // winding road out), to the zone's stores laydown beside its charging point instead, where the works out
    // there (pads, berms, aprons) draw their spares from.
    const lay = S.slot(at).pos, laydown = [[24, 0], [-24, 0], [0, 24], [0, -24], [32, 16], [-32, 16]].map(([dx, dz]) => P2([lay[0] + dx, lay[1] + dz])).find((q) => S.clear(q, 5));
    let yard = P2(free[(i * 5 + 2) % free.length] ?? slots.at(-1)), toTown = true, outward, back, round, start;
    for (const dest of [yard, laydown].filter(Boolean)) {
      outward = S.reach(dest, at, who); back = outward && S.reach(at, dest, who);
      if (!back) continue;
      round = [...go(outward), wait(300), ...go(back), wait(240)];
      start = outward.length;
      const program = [wait(600), ...forever([chargeIfAt(S, who, round, start, dest), ...round.slice(start), ...round.slice(0, start)])];
      if (!validateProgram(program)) { yard = dest; toTown = dest !== laydown; break; }
      back = null;
    }
    if (!back) { S.cut.set(m.key, { pos: at, job: `Stands beside ${m.ship.replace('ship-', 'ship ')} with no orders: no stores run from it fits a program.` }); return; }
    // Each starts beside its ship, where the layout's own check wants a carrier on the opening day, and
    // leaves ten minutes after the one before, so that they are spread along the road from then on.
    out.set(m.key, {
      pos: at, heading: 0, battery: r2(Math.min(0.95, 0.5 + 0.15 * i)),
      job: `Stores run for ${m.ship.replace('ship-', 'ship ')}${second ? ' (the second carrier on it)' : ''}: the ship's cargo came out by sol 3; its stores (spares, consumables, cable) come out as the works need them. Stand beside the drop five minutes while a pallet is set on, carry it ${toTown ? 'by the landing-zone road and the avenue to a free square of the cargo yard' : 'to the zone\'s stores laydown beside its charging point'}, four minutes to set it down, return. (The engine carries no pallets: the run is driven and timed.)`,
      cargo: { from: at, to: yard },
      program: [...(i ? [wait(600 * i)] : []), ...forever([chargeIfAt(S, who, round, start, yard), ...round.slice(start), ...round.slice(0, start)])],
    });
  });
}
// A charge from wherever a rotated round begins: the trip leaves from, and returns to, that point.
function chargeIfAt(S, who, round, start, fallback) {
  const before = round[(start + round.length - 1) % round.length], here = before.kind === 'go_to' ? before.pos : fallback;
  // (at the bank nearest that point: for a carrier at a ship, the landing zone's charging point)
  return chargeIf(S, who, here, here, 0.25, { slot: S.slot(here) });
}

function patrols(S, out) {
  const { V, net } = S;
  const ends = (id) => { const r = net.road(id)?.points; return r ? [r[0], r.at(-1)] : []; };
  const town = [...ends('avenue'), ...ends('street-1'), ...ends('street-2'), ...ends('street-end')];
  V.machines.filter((m) => m.file === 'scout.json').forEach((m, i) => {
    const who = { file: 'scout.json' };
    let stops;
    if (i === 0) stops = [town[1], town[0], town[6], town[7], town[2], town[3], town[5], town[4]].filter(Boolean);
    else { const r = net.road('reactor-road').points; stops = [r.at(-1), r.at(-3), r.at(-5)].filter(Boolean); }
    // A stop is on the road's right-hand side, a little in from its end.
    stops = stops.map((p) => P2(net.nearest(p))).filter((p) => S.clear(p, 2));
    // (a stop it cannot reach from the one before is left out of the round)
    for (let guard = 0; guard < 8; guard++) {
      const bad = stops.findIndex((stop, k) => !S.reach(stops[(k + stops.length - 1) % stops.length], stop, who));
      if (bad < 0 || stops.length <= 2) break;
      stops.splice(bad, 1);
    }
    const steps = [];
    try { stops.forEach((stop, k) => steps.push(...go(S.route(stops[(k + stops.length - 1) % stops.length], stop, who)), wait(45))); }
    catch (error) { S.cut.set(m.key, { pos: stops.at(-1), job: `Stands with no orders: its round has a stop it cannot reach (${error.message.replace(/^\w+: /, '')}).` }); return; }
    const slot = S.slot(), there = S.reach(stops.at(-1), slot.pos, who), back = there && S.reach(slot.pos, stops.at(-1), who);
    if (!back) { S.cut.set(m.key, { pos: stops.at(-1), job: 'Stands on the reactor road with no orders: it has no way in to a battery bank, and a patrol would run its battery flat in three sols.' }); return; }
    const charge = { kind: 'if', condition: { kind: 'battery_below', fraction: 0.2 }, then: [...go(there), { kind: 'charge', source: slot.bank, to_fraction: 0.95 }, ...go(back)] };
    out.set(m.key, {
      pos: stops.at(-1), heading: 0, battery: 0.8,
      job: i === 0 ? 'Inspection round of the town: the avenue end to end and each street, a stop at every road end, round and round; charge at a battery bank when low.'
        : 'Inspection run up and down the far end of the reactor road, a stop at each turn; in to a battery bank when low.',
      program: forever([charge, ...steps]),
    });
  });
  // A Mole goes round the reserved spots nearest its own, a minute's stop at each.
  // (the next spots the graders and Badgers will come to: the fleet spots nearest the zone's gate after the first
  // few, which are being paved; four a Mole)
  const ahead = V.landing.fleet_spots.slice().sort((a, b) => dist(a, V.landing.gate) - dist(b, V.landing.gate));
  V.machines.filter((m) => m.file === 'pathfinder-rover.json').forEach((m, i) => {
    const who = { file: 'pathfinder-rover.json' };
    const near = ahead.slice(8 + 3 * i, 11 + 3 * i);
    if (near.length < 2) return;
    // Round them in order of bearing, so the loop does not cross itself.
    const c = [near.reduce((s, p) => s + p[0], 0) / near.length, near.reduce((s, p) => s + p[1], 0) / near.length];
    const stops = near.sort((a, b) => Math.atan2(a[1] - c[1], a[0] - c[0]) - Math.atan2(b[1] - c[1], b[0] - c[0])).map(P2);
    const steps = [];
    for (let k = 0; k < stops.length; k++) {
      const way = S.reach(stops[(k + stops.length - 1) % stops.length], stops[k], who, { most: 12000 });
      if (!way) { S.cut.set(m.key, { pos: stops.at(-1), job: 'Stands in the fleet field with no orders: its round of the reserved spots is cut by ground it cannot cross.' }); return; }
      steps.push(...go(way), wait(60));
    }
    const slot = S.slot(stops.at(-1)), there = S.reach(stops.at(-1), slot.pos, who), back = there && S.reach(slot.pos, stops.at(-1), who);
    if (!back) { S.cut.set(m.key, { pos: stops.at(-1), job: 'Stands in the fleet field with no orders: it has no way in to a battery bank, and a survey round would run its battery flat in three sols.' }); return; }
    out.set(m.key, { pos: stops.at(-1), heading: 0, battery: 0.85,
      job: 'Survey the fleet field ahead of the graders: round three of the next reserved spots, a minute\'s stop at each; in to the zone\'s charging point when low.',
      program: forever([{ kind: 'if', condition: { kind: 'battery_below', fraction: 0.2 }, then: [...go(there), { kind: 'charge', source: slot.bank, to_fraction: 0.95 }, ...go(back)] }, ...steps]) });
  });
}

// The handler that is not at a ship cleans the solar field: down each service aisle, a stop at every
// row's end either side (brush the panels' near ends, check the posts), up the next aisle.
function handlers(S, out) {
  const { V } = S, aisles = V.solar?.aisles ?? [];
  const m = V.machines.find((x) => x.file === 'handler.json' && !x.ship);
  if (!m || !aisles.length) return;
  const who = { file: 'handler.json' }, stops = [];
  aisles.forEach((a, k) => {
    const n = Math.max(2, Math.round((a.to_z - a.from_z) / 40));
    for (let j = 0; j <= n; j++) { const f = k % 2 ? 1 - j / n : j / n; stops.push(P2([a.x, a.from_z + (a.to_z - a.from_z) * f])); }
  });
  // (out along the aisles and back the same way: the ends of the aisles lie 22 m beyond the rows, where a
  // handler passes from one aisle to the next clear of the arrays)
  const round = [...stops, ...stops.slice(1, -1).reverse()], steps = [];
  for (let k = 0; k < round.length; k++) {
    const way = S.reach(round[(k + round.length - 1) % round.length], round[k], who, { most: 20000 });
    if (!way) { S.cut.set(m.key, { pos: stops[0], job: `Stands at the solar field with no orders: its round of the service aisles is cut between ${P2(round[(k + round.length - 1) % round.length])} and ${P2(round[k])}.` }); return; }
    steps.push(...go(way), wait(240));
  }
  out.set(m.key, { pos: stops[0], heading: 0, battery: 0.9,
    job: `Solar field: down and up its ${aisles.length} service aisle${aisles.length > 1 ? 's' : ''}, four minutes at every 40 m (brush the array ends either side, check the posts); charge at a battery bank when low.`,
    program: forever([chargeIf(S, who, stops[0], stops[0]), ...steps]) });
}

/** For debugging one part at a time (tools/base/programs.mjs is otherwise run whole). */
export const parts = { quarry, pavers, grading, fillCrews, carriers, handlers, patrols, fillStock };

/** Everything a site file needs for its machines to work: mutates V. */
export async function withPrograms(V) {
  const terrain = await loadTerrainModel(V.site);
  const S = survey(V, terrain), out = new Map();
  const q = quarry(S, out);
  const paving = pavers(S, out);
  grading(S, out, paving);
  fillCrews(S, out);
  carriers(S, out);
  handlers(S, out);
  patrols(S, out);
  // Machines with nothing the engine can act out stand at home, or where their job is, with no program.
  const taken = new Set();
  const occupied = (p) => taken.has(p.join()) || V.machines.some((m) => !out.has(m.key) && m.parked && dist(m.pos, p) < 1);
  const standing = [];
  for (const m of V.machines) {
    let plan = out.get(m.key);
    if (plan) plan = { ...plan, battery: Math.max(0.05, Math.min(1, plan.battery)) };
    delete m.program; delete m.cargo;
    // (a program the engine would refuse is not sent: the machine stands, and says why)
    const invalid = plan && validateProgram(plan.program);
    if (invalid) { out.delete(m.key); S.cut.set(m.key, { pos: plan.pos, job: `Stands with no orders: its loop is too long for one engine program (${invalid}, ${JSON.stringify(plan.program).split('"kind"').length - 1} steps).` }); }
    if (plan && !invalid) {
      Object.assign(m, { pos: plan.pos, rot_y: plan.heading ?? 0, battery_fraction: plan.battery, job: plan.job, program: plan.program, ...(plan.cargo && { cargo: plan.cargo }) });
      delete m.parked; delete m.at;
    } else if (S.cut.has(m.key)) {
      const note = S.cut.get(m.key);
      Object.assign(m, { ...(note.pos && { pos: P2(note.pos) }), job: note.job });
    } else if (S.rest.has(m.key) || (!m.parked && /^(hauler|excavator|grader)-/.test(m.key))) {
      const bay = m.parked ? m.pos : S.bays.find((b) => !occupied(b));
      if (bay) { taken.add(bay.join()); Object.assign(m, { pos: bay, rot_y: 0, parked: true, at: 'depot apron', job: S.rest.get(m.key) ?? 'Home: a spare in a depot bay, no orders.' }); }
    } else if (/^handler-/.test(m.key) && !m.ship) m.job = 'Stands in the solar field with no orders: the engine keeps every machine 17 m from the middle of an array, which shuts the aisles between rows.';
    else if (/^handler-/.test(m.key)) m.job = `At ${m.ship.replace('ship-', 'ship ')}: stands by the drop with no orders (the engine has no action for lifting a pallet).`;
    else if (/^cable-layer-/.test(m.key) && !m.parked) m.job = 'Stands at the landing-zone hub with no orders (the engine has no action for ploughing in cable).';
    if (!m.program) standing.push(m.key);
    m.y = Math.round(terrain.heightAt(m.pos[0], m.pos[1]) * 1000) / 1000;
  }
  // Where to look for the quarry at work: between the first bench and the place its loads change hands.
  if (q.teams?.[0]?.cuts[0]) { const t = q.teams[0]; V.quarry.work = { at: P2([(t.cuts[0].c[0] + t.badgerAt[0]) / 2, (t.cuts[0].c[1] + t.badgerAt[1]) / 2]), note: 'the middle of the crews\' work today, for the camera' }; }
  // The plants' take, from the works programme: what the quarry fed them from their start-up to today.
  const bins = V.placements.filter((p) => p.file === 'feed-bin.json');
  const plantOn = V.works.tasks.find((t) => t.id === 'install-plant')?.end_sol ?? 0;
  const hours = Math.max(1, (V.sols_landing_to_opening - plantOn) * 24.6597);
  const kgPerHour = Math.round(V.quarry.pit.feed_m3_to_date * 1500 / hours / bins.length);
  V.feeds = bins.map((b) => ({ placement: b.key, kg_per_h: kgPerHour }));
  V.docs.machines = 'where each founder machine starts and what it does: job in words, program for the machine engine (docs/WORLD.md), written by tools/base/programs.mjs; a machine without a program stands where it is; cargo (carriers): the two ends of its pallet run';
  V.docs.feeds = 'feed bins and what their plants take, kg an hour (the engine meters it out of the bin)';
  return { standing, cut: [...S.cut.keys()], quarry: q, paving };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  for (const site of process.argv.slice(2).length ? process.argv.slice(2) : ['jezero', 'korolev']) {
    const file = path.join(CONTENT, `site-${site}.json`);
    const V = JSON.parse(fs.readFileSync(file, 'utf8'));
    // (The works areas follow from the programs: the programs are written on the layout's own areas.)
    V.areas = V.areas.filter((a) => !a.id.startsWith('works-'));
    const t0 = Date.now(), report = await withPrograms(V);
    // FOUNDER works only inside its areas: one for every work the programs do outside the layout's own.
    const works = workAreas(V);
    fs.writeFileSync(file, JSON.stringify(V, null, 1) + '\n');
    console.log(`${site}: ${works.length} work areas: ${works.map((a) => `${a.id} ${a.machines.join('+')}`).join('; ')}`);
    const steps = V.machines.filter((m) => m.program).map((m) => JSON.stringify(m.program).split('"kind"').length - 1);
    console.log(`${site}: ${steps.length} programs (longest ${Math.max(...steps)} steps and conditions) in ${Math.round((Date.now() - t0) / 1000)} s; ${report.standing.length} standing: ${report.standing.join(' ')}; of them cut off: ${report.cut.join(' ') || 'none'}; feeds ${JSON.stringify(V.feeds)}`);
  }
}
