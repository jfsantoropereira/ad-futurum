// The visible works of a base: engineered stockpiles, graded strips and
// sintered pads. Each is a program step like `dig` and `dump`, planned a
// pass at a time from the ground as it is.
//
// stockpile  A heap inside a footprint polygon, built in lifts under the head
//            of a stacker. Machines tip at the footprint's feed side and the
//            soil lands as cones at repose on a grid of head positions, lowest
//            lift first, each no higher than the heap may stand there. A heap
//            sixty metres by fifty and six high holds about nine thousand
//            cubic metres.
// grade      A strip (a centre line and a width) cut and filled to a profile.
//            The machine works lanes along the strip: what stands above the
//            profile is cut into the hopper, a pass's depth at a time, and
//            what lies below is filled from it. Ground left on the profile is
//            marked graded and counts as road.
// sinter     The same kind of strip, sintered to a slab a row of nodes at a
//            time at the energy the materials table gives sintered regolith.
//            Sintered ground is marked paved and counts as road.
import { biteBounds, CELL_M, MAX_BITE_RADIUS_M, REPOSE_DEG } from '../shared/ground.js';
import { MARS } from '../shared/constants.js';
import { sanitizeOre, subtractOre, takeOreShare } from '../shared/resources.js';
import { digPerformance, driveRates, EPS, GROUND, hopperSpace, massOf, stateOre, volumeOf } from '../shared/sim/model.js';
import { distance } from '../shared/sim/route.js';
import { SINTER } from '../shared/sim/soil.js';
import { publicState } from '../shared/sim/state.js';
import { drive, headingTo, minDuration, radiusOf, segment, UNLOAD_S_PER_M3 } from './world-actions.js';
import { cutRoom, stripSoil } from './world-dig.js';
import { inPolygon } from './world-land.js';

function withOre(state, ore) {
  const clean = sanitizeOre(ore);
  if (clean) return { ...state, ore: clean };
  if ('ore' in state) {
    const { ore: _drop, ...rest } = state;
    return rest;
  }
  return state;
}

const TAN = Math.tan(REPOSE_DEG * Math.PI / 180);
const NEAR_M = 0.05;
export const WORKS = {
  // Stockpile: spacing of the stacker's head positions, thickness of a lift,
  // and how far inside the footprint a head may stand.
  head_pitch_m: 4, lift_m: 1, head_inset_m: 2, heap_height_m: [1, 10], heap_default_m: 6,
  // The stacker lifts soil to the crown at this efficiency.
  stacker_efficiency: 0.5,
  // Grade and sinter: a pass is planned over this much of a lane at a time.
  pass_m: 16, strip_m: [2, 60], strip_width_m: [1, 40], tolerance_m: [0.02, 0.5], tolerance_default_m: 0.05,
  thickness_m: [0.02, 0.3], thickness_default_m: 0.05,
  // A paver keeps this share of its battery to get back to a charger.
  sinter_reserve: 0.1,
  // Longest stretch of heating or of travel that carries a bite, seconds.
  bite_s: 60,
};
const snap = (v) => Math.round(v / CELL_M) * CELL_M;
const round = (v) => Math.round(v * 1e4) / 1e4 || 0;

// ---- Stockpile ---------------------------------------------------------------
function edgeDistance(polygon, x, z) {
  let best = Infinity;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    const dx = b[0] - a[0], dz = b[1] - a[1], d = dx * dx + dz * dz;
    const f = d ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / d)) : 0;
    best = Math.min(best, Math.hypot(a[0] + f * dx - x, a[1] + f * dz - z));
  }
  return best;
}

// Head positions of a heap, the far side from the feed first, each with the
// height the heap may reach there: its flank must come down inside the footprint.
const heaps = new WeakMap();
function heap(step) {
  let found = heaps.get(step);
  if (found) return found;
  const polygon = step.polygon, limit = step.height_m ?? WORKS.heap_default_m;
  const xs = polygon.map((p) => p[0]), zs = polygon.map((p) => p[1]);
  const centre = [xs.reduce((a, b) => a + b, 0) / xs.length, zs.reduce((a, b) => a + b, 0) / zs.length];
  // The feed side is the polygon's first edge unless the step names a point.
  const a = polygon[0], b = polygon[1];
  const feed = step.feed ?? [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const heads = [];
  const pitch = WORKS.head_pitch_m;
  for (let x = snap(Math.min(...xs)) + pitch / 2; x < Math.max(...xs); x += pitch) {
    for (let z = snap(Math.min(...zs)) + pitch / 2; z < Math.max(...zs); z += pitch) {
      if (!inPolygon(polygon, x, z)) continue;
      const inside = edgeDistance(polygon, x, z);
      if (inside < WORKS.head_inset_m) continue;
      heads.push({ pos: [round(x), round(z)], cap: Math.min(limit, round(TAN * (inside - 0.5))), far: distance(feed, [x, z]) });
    }
  }
  heads.sort((p, q) => q.far - p.far || p.pos[0] - q.pos[0] || p.pos[1] - q.pos[1]);
  heaps.set(step, found = { heads, feed, centre });
  return found;
}

// How far out a cone with its crown at `top` over `pos` reaches before it runs into the ground.
const RAYS = Array.from({ length: 16 }, (_, k) => [Math.cos(k * Math.PI / 8), Math.sin(k * Math.PI / 8)]);
function coneReach(ground, pos, top) {
  let reach = 1;
  for (const [ux, uz] of RAYS) {
    let r = 0.5;
    while (r < 14 && ground.heightAt(pos[0] + r * ux, pos[1] + r * uz) < top - TAN * r) r += 0.5;
    if (r > reach) reach = r;
  }
  return Math.min(14, reach + 1);
}

export function* stockpile(site, thing, model, step, t) {
  const { state } = thing, owner = thing.owner.id, ground = site.ground;
  const volume = volumeOf(state.soil);
  if (volume <= EPS) return { advance: true };
  // The stacker is FOUNDER's plant.
  if (owner !== site.founder) return { stop: 'no_rights' };
  const { heads, feed, centre } = heap(step);
  if (!heads.length) return { stop: 'dump_full' };
  // The machine tips from just outside the footprint, at the feed.
  const out = distance(feed, centre), gap = radiusOf(thing, model) + 1.5;
  const stand = [round(feed[0] + (feed[0] - centre[0]) * gap / out), round(feed[1] + (feed[1] - centre[1]) * gap / out)];
  if (distance(state.pos, stand) > 0.3) {
    const move = yield* drive(site, thing, model, stand, t, true);
    return move.stop === 'no_entry' ? { stop: 'no_path' } : move;
  }
  const work = thing.work ??= {};
  // The lowest lift still open, and the heads on it.
  const height = (head) => ground.heightAt(head.pos[0], head.pos[1]) - ground.virginHeightAt(head.pos[0], head.pos[1]);
  let lift = Infinity;
  const open = [];
  for (let i = 0; i < heads.length; i++) {
    if (i && i % 16 === 0) yield;
    const head = heads[i];
    if (work.shut?.[i] || head.cap < 0.3) continue;
    const y = height(head);
    if (y >= head.cap - 0.05) continue;
    const k = Math.floor((y + 0.05) / WORKS.lift_m);
    if (k < lift) { lift = k; open.length = 0; }
    if (k === lift) open.push({ i, head });
  }
  if (!open.length) return { stop: 'dump_full' };
  const currentOre = stateOre(state);
  let busy = null, chosen = null;
  for (const { i, head } of open) {
    const base = ground.virginHeightAt(head.pos[0], head.pos[1]);
    const top = round(base + Math.min(head.cap, (lift + 1) * WORKS.lift_m));
    const bite = { kind: 'dump', rule: 2, x: head.pos[0], z: head.pos[1], soil: state.soil,
      ...(currentOre && { ore: currentOre }), top_m: top,
      spread_m: Math.ceil(coneReach(ground, head.pos, top) * 4) / 4 };
    const box = biteBounds(bite);
    if (!site.land.mayWork(owner, box)) { work.shut = { ...work.shut, [i]: true }; continue; }
    const held = site.held(thing, box);
    if (held) { if (!busy || held.until < busy.until) busy = held; continue; }
    chosen = { i, head, bite, box, top };
    break;
  }
  if (!chosen) return busy ? { wait: 'reserved', box: busy.box, until: busy.until } : { stop: 'dump_full' };
  const { i, bite, box, top } = chosen;
  const edit = site.prepare(bite);
  if (edit.volume_m3 <= 1e-6) {
    // Nothing fits under this head for now: its neighbours have risen round it.
    work.shut = { ...work.shut, [i]: true };
    return { skip: true };
  }
  const seconds = edit.volume_m3 * UNLOAD_S_PER_M3;
  // Tipping, and the stacker's work of lifting the load to the crown.
  const rise = Math.max(1.5, top - ground.heightAt(state.pos[0], state.pos[1]));
  const energy = Math.max(massOf(edit.soil, edit.ore) * MARS.g * rise / WORKS.stacker_efficiency / 3600,
    Math.max(100, model.scoop_W) * seconds / 3600) + model.aux_W * seconds / 3600;
  if (state.battery_Wh < energy) return { stop: 'no_charge' };
  const duration = minDuration(seconds);
  if (site.protect(thing, box, t, box, t + duration)) {
    work.shut = { ...work.shut, [i]: true };
    return { skip: true };
  }
  const taken = site.reserve(thing, edit.reads, t + duration);
  if (taken === 'plan_boundary') return { wait: taken };
  if (taken) return { wait: 'reserved', box: taken.box, until: taken.until };
  thing.work = {};
  const nextSoil = state.soil.map((v, k) => Math.max(0, v - edit.soil[k]));
  const nextOre = !currentOre || volumeOf(nextSoil) <= 1e-12 ? null
    : edit.ore ? subtractOre(currentOre, edit.ore)
    : takeOreShare(currentOre, Math.min(1, edit.volume_m3 / volume)).remaining;
  return { current: segment('dump', t, duration, state, withOre({
    ...state, heading: headingTo(state.pos, chosen.head.pos), battery_Wh: state.battery_Wh - energy,
    soil: nextSoil,
  }, nextOre), { bite }), edit };
}

// ---- Strips: the geometry grade and sinter share ----------------------------
// Lanes run along the strip's centre line, side by side across its width.
function strip(step, half) {
  const L = distance(step.from, step.to), ux = (step.to[0] - step.from[0]) / L, uz = (step.to[1] - step.from[1]) / L;
  const r = Math.max(CELL_M, Math.min(snap(half), MAX_BITE_RADIUS_M, snap(step.width_m / 2)));
  const count = Math.max(1, Math.ceil(step.width_m / (2 * r) - 1e-9));
  const offsets = Array.from({ length: count }, (_, j) => count === 1 ? 0 : -step.width_m / 2 + r + j * (step.width_m - 2 * r) / (count - 1));
  // A point `s` along the strip and `c` across it.
  const at = (s, c) => [round(step.from[0] + s * ux - c * uz), round(step.from[1] + s * uz + c * ux)];
  return { L, ux, uz, r, offsets, at };
}

// The least-squares line through the site's own ground along the centre line:
// about as much to cut as to fill.
const fits = new WeakMap();
function profile(step, ground) {
  if (step.heights) return step.heights;
  let found = fits.get(step);
  if (found) return found;
  const L = distance(step.from, step.to), n = Math.max(2, Math.round(L));
  let ss = 0, sh = 0, sss = 0, ssh = 0;
  for (let k = 0; k <= n; k++) {
    const f = k / n, h = ground.virginHeightAt(step.from[0] + f * (step.to[0] - step.from[0]), step.from[1] + f * (step.to[1] - step.from[1]));
    ss += f; sh += h; sss += f * f; ssh += f * h;
  }
  const slope = ((n + 1) * ssh - ss * sh) / ((n + 1) * sss - ss * ss), start = (sh - slope * ss) / (n + 1);
  fits.set(step, found = [round(start), round(start + slope)]);
  return found;
}

// ---- Grade -------------------------------------------------------------------
export function* grade(site, thing, model, step, t) {
  if (!model.cutter || !model.drive_W || !model.hopper_m3 || !(model.scoop_reach_m > 0)) return { stop: 'blocked' };
  const { state } = thing, owner = thing.owner.id, ground = site.ground;
  const geo = strip(step, model.cutter.width_m / 2), { L, ux, uz, r, offsets } = geo;
  const [h0, h1] = profile(step, ground), tol = step.tolerance_m ?? WORKS.tolerance_default_m, fall = step.crossfall ?? 0;
  const slope = (h1 - h0) / L;
  const plane = [step.from[0], step.from[1], h0, round(slope * ux - fall * uz), round(slope * uz + fall * ux)];
  const target = (x, z) => plane[2] + plane[3] * (x - plane[0]) + plane[4] * (z - plane[1]);
  const reach = Math.min(6, model.scoop_reach_m);
  const work = thing.work ??= { lane: 0, dir: 1, s: 0, graded: false, idle: 0 };
  const carried = volumeOf(state.soil);
  const hasDisaggregatedOre = carried <= EPS && Boolean(sanitizeOre(state.ore));
  const room = hasDisaggregatedOre ? 0 : hopperSpace(model, publicState(state));

  // What a stretch of a lane still needs: the most to cut, the most to fill, and whether any of it is unmarked.
  const survey = (c, s0, s1) => {
    let over = 0, under = 0, raw = false;
    for (let s = s0; s <= s1 + 1e-9; s += 2 * CELL_M) for (let k = -1; k <= 1; k++) {
      const [x, z] = geo.at(s, c + k * (r - CELL_M));
      const diff = ground.heightAt(x, z) - target(x, z);
      if (diff > tol) over = Math.max(over, Math.min(diff, cutRoom(ground, x, z)));
      else if (diff < -tol) under = Math.max(under, -diff);
      else if (!GROUND[ground.materialAt(x, z)].road) raw = true;
    }
    if (site.meter) site.meter.work += 20 * (s1 - s0) / CELL_M;
    return { over, under, raw };
  };

  let full = false, empty = false, blocked = false, busy = null;
  for (let tried = 0; tried <= offsets.length * Math.ceil(L / WORKS.pass_m) + 1; tried++) {
    if (tried && tried % 3 === 0) yield;
    if (work.lane >= offsets.length) {
      // A whole sweep made. Go round again while passes still change the ground.
      if (!work.moved) break;
      Object.assign(work, { lane: 0, s: 0, moved: false });
    }
    const c = offsets[work.lane], forward = work.dir > 0;
    const s0 = work.s, s1 = Math.min(L, s0 + WORKS.pass_m);
    const next = () => {
      if (s1 >= L - 1e-9) Object.assign(work, { lane: work.lane + 1, s: 0, dir: -work.dir });
      else work.s = s1;
    };
    // Along the lane in the direction of this pass.
    const a = forward ? geo.at(s0, c) : geo.at(L - s0, c), b = forward ? geo.at(s1, c) : geo.at(L - s1, c);
    const lo = Math.min(forward ? s0 : L - s1, forward ? s1 : L - s0), hi = lo + (s1 - s0);
    const needs = survey(c, lo, hi);
    const cutting = needs.over > 0 && room > EPS, filling = needs.under > 0 && carried > EPS;
    if (!cutting && !filling && !needs.raw) {
      full ||= needs.over > 0;
      empty ||= needs.under > 0;
      next();
      continue;
    }
    const d = forward ? 1 : -1, stand = [round(a[0] - d * reach * ux), round(a[1] - d * reach * uz)];
    if (distance(state.pos, stand) > NEAR_M) {
      const move = yield* drive(site, thing, model, stand, t, true);
      if (move.stop === 'no_path' || move.stop === 'no_entry') { blocked = true; next(); continue; }
      return move;
    }
    const soil = cutting ? stripSoil(ground, a, b) : null;
    const perf = soil && digPerformance(model, publicState(state).load_kg, Math.min(needs.over, model.cutter.max_depth_m), 2 * r, 0, soil, 1);
    const carryOre = stateOre(state);
    const bite = { kind: 'grade', rule: 2, x: a[0], z: a[1], x2: b[0], z2: b[1], radius: r,
      depth: perf ? Math.max(1e-5, Math.floor(perf.depth * 1e5) / 1e5) : 0, plane, tol, carry: state.soil,
      ...(carryOre && { carry_ore: carryOre }), room: Math.floor(room * 1e6) / 1e6,
      spread_m: Math.min(12, Math.ceil((r + Math.max(needs.under, perf?.depth ?? 0) / TAN + 0.75) * 4) / 4) };
    const box = biteBounds(bite);
    if (!site.land.mayWork(owner, box)) return { stop: 'no_rights' };
    const edit = site.prepare(bite);
    if (!edit.cells.length) { next(); continue; }
    const length = s1 - s0;
    const roll = driveRates(model, publicState(state).load_kg, 'loose')(0);
    const speed = perf && edit.cut_m3 > EPS ? Math.min(perf.speed_mps, roll.speed_mps) : roll.speed_mps / 2;
    const seconds = length / speed;
    // Cutting at the blade's power; otherwise the drive along the lane. Filling lifts the soil out of the hopper.
    const energy = (perf && edit.cut_m3 > EPS ? perf.Wh_per_m3 * perf.m3PerSecond * seconds : roll.Wh_per_m * length * 2) +
      edit.fill_m3 * MARS.regolith_density * MARS.g * 0.5 / 3600;
    if (state.battery_Wh < energy) return { stop: 'no_charge' };
    const duration = minDuration(seconds);
    const core = [Math.min(a[0], b[0]) - r, Math.min(a[1], b[1]) - r, Math.max(a[0], b[0]) + r, Math.max(a[1], b[1]) + r];
    const standing = site.protect(thing, box, t, core, t + duration);
    if (standing === 'passing' || standing === 'yield') { busy ??= { box, until: t + 2000 }; next(); continue; }
    if (standing) { blocked = true; next(); continue; }
    const taken = site.reserve(thing, edit.reads, t + duration);
    if (taken === 'plan_boundary') return { wait: taken };
    if (taken) { if (!busy || taken.until < busy.until) busy = taken; next(); continue; }
    next();
    Object.assign(work, { graded: true, moved: work.moved || edit.cut_m3 + edit.fill_m3 > 1e-4, travel: 0, route: null });
    const nextSoil = state.soil.map((v, k) => Math.max(0, v + edit.soil[k]));
    const nextOre = volumeOf(nextSoil) <= 1e-12 ? null : 'ore_end' in edit ? edit.ore_end : state.ore ?? null;
    return { current: segment('grade', t, duration, state, withOre({
      ...state, pos: [round(b[0] - d * reach * ux), round(b[1] - d * reach * uz)], heading: headingTo([0, 0], [d * ux, d * uz]),
      battery_Wh: state.battery_Wh - energy, soil: nextSoil,
    }, nextOre), { bite }), edit };
  }
  if (busy) return { wait: 'reserved', box: busy.box, until: busy.until };
  // Nothing more this machine can do as it is: too full to cut, or nothing to fill with.
  if (full && room <= EPS) return step.on_full === 'next' && carried > EPS ? { advance: true } : { stop: 'full' };
  if (empty && !full) return { stop: 'no_soil' };
  if (work.graded) return { advance: true };
  return { stop: blocked ? 'dig_blocked' : 'at_grade' };
}

// ---- Sinter ------------------------------------------------------------------
export function* sinter(site, thing, model, step, t) {
  const power = model.charge_W - model.aux_W;
  const heatShare = power / model.charge_W;
  if (!model.drive_W || !(power > 0)) return { stop: 'blocked' };
  const { state } = thing, owner = thing.owner.id, ground = site.ground;
  const geo = strip(step, model.width_m / 2), { L, ux, uz, r, offsets } = geo;
  const thickness = step.thickness_m ?? WORKS.thickness_default_m;
  const column = thickness * SINTER.density / MARS.regolith_density;
  const work = thing.work ??= { lane: 0, s: 0, paved: false };
  const rows = Math.floor(L / CELL_M + 1e-6);
  // Can this node be sintered: soil there, enough of it, and no slab yet?
  const pavable = (x, z) => {
    const cell = ground.layersAt(x, z);
    return cell?.[4] !== 2 && cutRoom(ground, x, z) >= column;
  };
  let blocked = false, busy = null;
  for (let tried = 0; work.lane < offsets.length; tried++) {
    if (tried && tried % 64 === 0) yield;
    if (work.s >= rows) { Object.assign(work, { lane: work.lane + 1, s: 0 }); continue; }
    const c = offsets[work.lane], s = work.s * CELL_M;
    let open = false;
    for (let k = -r + CELL_M / 2; k < r && !open; k += CELL_M) open = pavable(...geo.at(s, c + k)) || pavable(...geo.at(Math.min(L, s + CELL_M), c + k));
    if (!open) { work.s++; continue; }
    // The head is under the machine: it stands on the row it sinters.
    const a = geo.at(s, c);
    if (distance(state.pos, a) > NEAR_M) {
      const move = yield* drive(site, thing, model, a, t, true);
      if (move.stop === 'no_path' || move.stop === 'no_entry') { blocked = true; Object.assign(work, { lane: work.lane + 1, s: 0 }); continue; }
      return move;
    }
    // A row and the one after it: rows already sintered are passed over, and on a slant none is missed.
    const b = geo.at(Math.min(L, s + CELL_M), c);
    const bite = { kind: 'pave', rule: 2, x: a[0], z: a[1], x2: b[0], z2: b[1], radius: r, thickness };
    ground.spread(bite);
    const box = biteBounds(bite);
    if (!site.land.mayWork(owner, box)) return { stop: 'no_rights' };
    const edit = site.prepare(bite);
    if (!edit.nodes) { work.s++; continue; }
    // Heat already put into this row by an earlier visit is still in it.
    const key = a[0] + ',' + a[1];
    const banked = thing.heat?.at === key ? thing.heat.J : 0;
    const need = edit.mass_kg * SINTER.J_per_kg - banked;
    const spare = (state.battery_Wh - model.battery_Wh * WORKS.sinter_reserve) * 3600 * heatShare;
    if (!(spare > 1)) return { stop: 'no_charge' };
    const last = WORKS.bite_s * power;
    if (spare < need || need > last + 1) {
      // Heat the row: up to the final minute that finishes it if the battery
      // has that much, otherwise with all the battery can spare.
      const given = spare >= need ? need - last : spare;
      return { current: segment('sinter', t, minDuration(given / power), state, { ...state, heading: headingTo([0, 0], [ux, uz]), battery_Wh: state.battery_Wh - given / (3600 * heatShare) }),
        heat: { at: key, J: banked + given } };
    }
    const duration = minDuration(need / power);
    const standing = site.protect(thing, box, t, box, t + duration);
    if (standing === 'passing' || standing === 'yield') return { wait: 'reserved', box, until: t + 2000 };
    if (standing) { blocked = true; work.s++; continue; }
    const taken = site.reserve(thing, edit.reads, t + duration);
    if (taken === 'plan_boundary') return { wait: taken };
    if (taken) return { wait: 'reserved', box: taken.box, until: taken.until };
    Object.assign(work, { s: work.s + 1, paved: true, travel: 0, route: null });
    return { current: segment('sinter', t, duration, state, {
      ...state, heading: headingTo([0, 0], [ux, uz]), battery_Wh: state.battery_Wh - Math.max(0, need) / (3600 * heatShare),
    }, { bite }), edit, heat: null };
  }
  if (busy) return { wait: 'reserved', box: busy.box, until: busy.until };
  if (work.paved) return { advance: true };
  return { stop: blocked ? 'dig_blocked' : 'paved' };
}
