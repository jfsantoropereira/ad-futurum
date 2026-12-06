// Excavation and small piles, planned the way a site engineer would.
//
// A dig rectangle is cut in layers of parallel lanes. Every lane starts at the
// rectangle's entry side and runs straight in. The entry side is the lowest
// side of the rectangle unless the step names one, so the lanes run up the
// fall of the ground and a loaded machine comes out downhill or level. No cut
// goes below a ramp that falls from the height at the lane's mouth at a grade
// the loaded machine can climb, so the floor behind a machine always leads
// back out, on any slope. A pass is one strip: drive in along the lane, cut
// the strip moving forward, reverse out to the entry, step sideways to the
// next lane.
//
// A crew shares a face. A strip holds only the ground its cut and the slump
// from it really touch, and only until the cut has happened, so machines work
// every third lane or so at once and nobody waits for a whole face.
//
// A dump step names a small pile: a centre and a radius. Soil is tipped at the
// toe of the pile on the side the machine comes from, and the pile grows
// outwards to its radius and no further. Large heaps are `stockpile` steps
// (world-works.js).
import { biteBounds, CELL_M, MAX_BITE_RADIUS_M, REPOSE_DEG } from '../shared/ground.js';
import { addOre, emptyOre, sanitizeOre, subtractOre, takeOreShare } from '../shared/resources.js';
import { digPerformance, EPS, GROUND, hopperSpace, massOf, slopeLimit, SOILS, stateOre, volumeOf } from '../shared/sim/model.js';
import { ENTRY_SIDES, PROGRAM_LIMITS } from '../shared/sim/program.js';
import { distance } from '../shared/sim/route.js';
import { cutAs } from '../shared/sim/soil.js';
import { publicState } from '../shared/sim/state.js';
import { drive, headingTo, legs, minDuration, radiusOf, segment, unloadCost } from './world-actions.js';

function withOre(state, ore) {
  const clean = sanitizeOre(ore);
  if (clean) return { ...state, ore: clean };
  if ('ore' in state) {
    const { ore: _drop, ...rest } = state;
    return rest;
  }
  return state;
}

// A ramp is cut at this share of the grade the machine climbs with a full hopper.
const RAMP_SHARE = 0.8;
const CUT_TOLERANCE_M = 0.02;
const MAX_CUT_M = 2;
// One tipped load. Its cone stays clear of the machine that tipped it.
const DUMP_BITE_M3 = 1.2;
// A pile is approached from sides about this far apart round its rim.
const BEARING_M = 2.5;
const NEAR_M = 0.05;
const TAN = Math.tan(REPOSE_DEG * Math.PI / 180);
// Inward direction for each entry side: west, east, north, south.
const INWARD = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const snap = (v) => Math.round(v / CELL_M) * CELL_M;

// The lowest side of a rectangle, by the mean virgin height along each edge.
// It depends only on the rectangle and the site's own ground, so every
// machine of a crew, whatever its design, comes to the same side.
const sides = new WeakMap();
export function entrySide(step, ground) {
  if (step.entry) return ENTRY_SIDES.indexOf(step.entry);
  let side = sides.get(step);
  if (side !== undefined) return side;
  const lo = step.from.map((x, i) => snap(Math.min(x, step.to[i]))), hi = step.from.map((x, i) => snap(Math.max(x, step.to[i])));
  const mean = (ax, az, bx, bz) => {
    let sum = 0;
    for (let k = 0; k <= 8; k++) sum += ground.virginHeightAt(ax + (bx - ax) * k / 8, az + (bz - az) * k / 8);
    return sum / 9;
  };
  const heights = [mean(lo[0], lo[1], lo[0], hi[1]), mean(hi[0], lo[1], hi[0], hi[1]), mean(lo[0], lo[1], hi[0], lo[1]), mean(lo[0], hi[1], hi[0], hi[1])];
  side = 0;
  for (let k = 1; k < 4; k++) if (heights[k] < heights[side] - 1e-3) side = k;
  sides.set(step, side);
  return side;
}

function layout(step, model, ground) {
  const lo = step.from.map((x, i) => snap(Math.min(x, step.to[i])));
  const hi = step.from.map((x, i) => snap(Math.max(x, step.to[i])));
  const side = entrySide(step, ground), n = INWARD[side];
  const along = side < 2 ? 0 : 1, across = 1 - along;
  const length = hi[along] - lo[along], width = hi[across] - lo[across];
  const radius = Math.max(CELL_M * 0.75, Math.min(model.cutter.width_m / 2, MAX_BITE_RADIUS_M));
  const pitch = Math.max(1, Math.round(1.25 * radius / CELL_M)) * CELL_M;
  const lanes = [];
  if (width <= 2 * radius) lanes.push((lo[across] + hi[across]) / 2);
  else {
    for (let c = lo[across] + radius; c <= hi[across] - radius + 1e-9; c += pitch) lanes.push(c);
    if (hi[across] - radius - lanes.at(-1) > CELL_M / 2) lanes.push(hi[across] - radius);
  }
  const edge = n[along] > 0 ? lo[along] : hi[along];
  const reach = Math.min(6, model.scoop_reach_m);
  const tenth = (v) => Math.round(v * 1e4) / 1e4 || 0;
  const point = (c, s) => {
    const p = [0, 0];
    p[along] = tenth(edge + n[along] * s);
    p[across] = tenth(c);
    return p;
  };
  const across0 = lanes[0] - radius - 0.5, across1 = lanes.at(-1) + radius + 0.5;
  return {
    side, n, along, across, length, width, radius, lanes, reach, point,
    rect: length > 0 || width > 0 ? [...lo, ...hi] : null,
    heading: headingTo([0, 0], n),
    // Where a machine stands along the lane and across it.
    locate(pos) {
      const s = (pos[along] - edge) * n[along], c = pos[across];
      // In the cut: past the mouth of a lane and not beyond where a machine stands for the last strip.
      return { s, c, inside: s > -reach + NEAR_M && s <= length - reach + 0.5 && c >= across0 && c <= across1 };
    },
  };
}

// The owner's plot nearest a point, for a refusal to point at.
export function ownLand(site, owner, pos) {
  let best = null, gap = Infinity;
  for (const p of site.land.owned(owner)) {
    if ((p.kind === 'area') !== (owner === site.founder)) continue;
    const [x0, z0, x1, z1] = p.rect, dx = Math.max(x0 - pos[0], 0, pos[0] - x1), dz = Math.max(z0 - pos[1], 0, pos[1] - z1);
    // Equal gaps go to the lower ID: the answer is stored with a stop and must replay the same.
    const d = Math.hypot(dx, dz);
    if (d < gap || d === gap && p.id < best.id) [best, gap] = [p, d];
  }
  return best ? { own_plot: best.id, own_x0_m: best.rect[0], own_z0_m: best.rect[1], own_x1_m: best.rect[2], own_z1_m: best.rect[3] } : { own_plot: null };
}

// A drive that failed, as a lane or a side shut for it keeps it: the point, the stop
// and what stood in the way (route detail, kept small: this rides in the work cursor).
function noWay(point, move) {
  const d = move.detail ?? {};
  return { cause: 'no_way_there', point: point.map((v) => Math.round(v * 100) / 100), stop: move.stop,
    ...(d.blocker && { blocker: d.blocker, keep_out_m: d.keep_out_m }), ...(d.parcel && { parcel: d.parcel }),
    ...(d.nearest_clear && { nearest_clear: d.nearest_clear }) };
}
// Counts of why lanes or sides were shut, under `prefix`, and the first that had no way there.
function shutCauses(shut, prefix) {
  const out = { [prefix + 'no_way_there']: 0, [prefix + 'not_drivable']: 0, [prefix + 'nothing_left']: 0, [prefix + 'off_your_land']: 0, [prefix + 'occupied']: 0 };
  let approach = null;
  for (const key of Object.keys(shut ?? {}).sort((a, b) => a - b)) {
    const why = shut[key];
    // Older cursors kept only true.
    const cause = why?.cause ?? 'not_drivable';
    out[prefix + cause] = (out[prefix + cause] ?? 0) + 1;
    if (cause === 'no_way_there' && !approach) approach = { point: why.point, stop: why.stop, ...(why.blocker && { blocker: why.blocker, keep_out_m: why.keep_out_m }),
      ...(why.parcel && { parcel: why.parcel }), ...(why.nearest_clear && { nearest_clear: why.nearest_clear }) };
  }
  return { ...out, ...(approach && { approach }) };
}

/** How far down a node may be cut: all the way in soil, to the slab on paved ground, and on rock only what lies on it. */
export function cutRoom(ground, x, z) {
  const cell = ground.layersAt(x, z);
  if (cell?.[4] === 2) return Math.max(0, cell[0] - cell[3]);
  return GROUND[ground.baseMaterialAt(x, z)].soil ? Infinity : Math.max(0, cell?.[0] ?? 0);
}

/** The hardest soil a blade meets along a strip, or null where there is none to cut. */
export function stripSoil(ground, from, to) {
  let found = null;
  for (let k = 0; k <= 4; k++) {
    const material = cutAs(ground.materialAt(from[0] + (to[0] - from[0]) * k / 4, from[1] + (to[1] - from[1]) * k / 4));
    if (SOILS.includes(material) && (!found || GROUND[material].cohesion > GROUND[found].cohesion)) found = material;
  }
  return found;
}

export function* dig(site, thing, model, step, t) {
  if (!model.cutter || !model.drive_W || !model.hopper_m3 || !(model.scoop_reach_m > 0)) return { stop: 'blocked' };
  const owner = thing.owner.id, { state } = thing, ground = site.ground;
  const plan = layout(step, model, ground), { lanes, reach } = plan;
  const rightsDetail = (box) => ({ x0_m: box[0], z0_m: box[1], x1_m: box[2], z1_m: box[3],
    ...ownLand(site, owner, [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2]) });
  const area = plan.rect ?? [step.from[0], step.from[1], step.from[0], step.from[1]];
  if (!site.land.mayWork(owner, area)) return { stop: 'no_rights', detail: rightsDetail(area) };
  const work = thing.work ??= { lane: -1, phase: 'cut', dug: false };
  const test = legs(site, thing, model);
  // A machine goes into the cut empty and comes out full. It only takes a lane
  // it could also drive with a full hopper.
  const loaded = legs(site, thing, model, model.hopper_kg);
  const here = plan.locate(state.pos);
  const outside = !here.inside;
  const exit = plan.point(here.c, -reach);

  // Reverse straight out along the lane the machine is in. The lane floor never
  // drops below the ramp, so this leg is one the machine can climb.
  // With a crew at work the lanes either side may have been cut deeper since
  // this machine drove in, and their slump can lie across its way back. Then
  // it finds a way round to its own mouth or to another lane's; if there is none
  // yet it waits for the crew to cut it free before giving up with `no_exit`.
  function* leave(then) {
    if (outside) return then;
    work.then = then;
    work.phase = 'leave';
    if (state.battery_Wh <= EPS) return { stop: 'no_charge' };
    const leg = test.leg(state, exit, t);
    if (leg && distance(leg.end.pos, exit) <= NEAR_M) return { current: leg };
    if (leg) return { stop: 'no_charge' };
    const mouths = [exit, ...lanes.map((c) => plan.point(c, -reach)).sort((p, q) => distance(state.pos, p) - distance(state.pos, q) || p[0] - q[0] || p[1] - q[1]).slice(0, 4)];
    let last = null;
    for (const mouth of mouths) {
      const move = yield* drive(site, { ...thing, work: { travel: 0 } }, model, mouth, t, true);
      if (move.current) return move;
      last = move;
    }
    work.stuck = (work.stuck ?? 0) + 1;
    if (work.stuck > 40) {
      // Down in its cut with every way out tried, again and again.
      return { stop: 'no_exit', detail: { why: 'no lane mouth of the cut could be reached from where the machine stands', tries: work.stuck,
        mouths: mouths.map((p) => p.map((v) => Math.round(v * 100) / 100)), last_stop: last?.stop ?? null,
        ...(last?.detail?.blocker !== undefined && { blocker: last.detail.blocker }), ...(last?.detail?.parcel && { parcel: last.detail.parcel }) } };
    }
    return { wait: 'reserved', box: plan.rect, until: t + 15000 };
  }
  if (work.phase === 'leave') {
    const then = work.then;
    if (outside) {
      Object.assign(work, { phase: 'cut', then: null, stuck: 0 });
      return then;
    }
    return yield* leave(then);
  }

  // Disaggregated ore stores embodied energy in stock_mJ rather than soil_mJ;
  // do not mix fresh bulk soil on top of it until the ore has been unloaded.
  const hasDisaggregatedOre = volumeOf(state.soil) <= EPS && Boolean(sanitizeOre(state.ore));
  const space = hasDisaggregatedOre ? 0 : hopperSpace(model, publicState(state));
  if (space <= EPS) {
    return yield* leave(step.on_full === 'next' && volumeOf(state.soil) > EPS ? { advance: true } : { stop: 'full' });
  }
  if (work.phase === 'back') {
    if (!outside) return yield* leave({ skip: true });
    work.phase = 'cut';
  }

  const loadKg = publicState(state).load_kg;
  const ramped = plan.rect && plan.length > 0;
  const grade = ramped ? Math.floor(RAMP_SHARE * slopeLimit(model, model.hopper_kg) * 1e4) / 1e4 : 0;
  // Soil still to come off at a point of a lane. The ramp falls from the
  // virgin height at the lane's mouth, whatever the slope of the ground.
  const mouths = new Map();
  const mouthOf = (c) => {
    let y = mouths.get(c);
    if (y === undefined) {
      const [x, z] = plan.point(c, 0);
      mouths.set(c, y = ground.virginHeightAt(x, z));
    }
    return y;
  };
  const need = (c, s) => {
    const [x, z] = plan.point(c, s);
    const virgin = ground.virginHeightAt(x, z), level = ground.heightAt(x, z);
    let floor = step.height_m === undefined ? virgin - step.depth_m : Math.max(virgin - MAX_CUT_M, step.height_m);
    if (ramped) floor = Math.max(floor, mouthOf(c) - grade * s);
    const over = level - floor;
    if (over <= CUT_TOLERANCE_M) return 0;
    return Math.min(over, cutRoom(ground, x, z));
  };
  // The first stretch of a lane that still needs cutting.
  const stretch = (c) => {
    let from = -1, to = -1, most = 0;
    for (let s = 0; s <= plan.length + 1e-9; s += CELL_M) {
      const over = need(c, s);
      if (over > CUT_TOLERANCE_M) {
        if (from < 0) from = s;
        to = s;
        most = Math.max(most, over);
      } else if (from >= 0 && s - to > 2 * CELL_M) break;
    }
    if (site.meter) site.meter.work += 12 * (plan.length / CELL_M + 1);
    return from < 0 ? null : { from, to, most };
  };

  // Why a lane with soil left was passed over: something in the way, or only
  // the pit's own walls (`benched`: the machine cannot stand that close to them).
  let chosen = null, busy = null, rights = false, hindered = false, benched = false, finished = 0;
  // Why lanes were passed over, for a dig_blocked stop to say.
  const passed = { lanes_shut: 0, lanes_rock: 0, lanes_too_hard: 0, lanes_occupied: 0, lanes_too_steep: 0 };
  const wait = (box, until) => {
    if (!busy || until < busy.until) busy = { box, until };
  };
  // Which lanes to try, in order. Carrying on a sweep: the next lane along. Starting
  // afresh: the lanes with the most still to cut first, which are the ones the
  // rest of the crew is not on, so a crew packs itself across the face.
  let order;
  if (work.lane < 0) {
    const open = [];
    for (let j = 0; j < lanes.length; j++) {
      if (j && j % 4 === 0) yield;
      if (work.shut?.[j]) { hindered = true; passed.lanes_shut++; continue; }
      const run = stretch(lanes[j]);
      if (run) open.push({ j, run });
      else finished++;
    }
    open.sort((p, q) => Math.round(q.run.most * 50) - Math.round(p.run.most * 50) || Math.abs(lanes[p.j] - here.c) - Math.abs(lanes[q.j] - here.c) || p.j - q.j);
    order = open;
  } else order = lanes.map((_, k) => ({ j: (work.lane + k) % lanes.length }));
  let tried = 0;
  for (const entry of order) {
    const j = entry.j;
    if (work.shut?.[j]) { hindered = true; passed.lanes_shut++; continue; }
    if (tried++) yield;
    const run = entry.run ?? stretch(lanes[j]);
    if (!run) continue;
    const from = plan.point(lanes[j], run.from), to = plan.point(lanes[j], run.to);
    const soil = stripSoil(ground, from, to);
    if (!soil) { hindered = true; passed.lanes_rock++; continue; }
    const stand = plan.point(lanes[j], run.from - reach);
    const back = plan.point(lanes[j], run.from - reach - Math.max(0.5, model.wheelbase_m));
    const slope = (ground.heightAt(stand[0], stand[1]) - ground.heightAt(back[0], back[1])) / Math.max(0.5, model.wheelbase_m);
    const perf = digPerformance(model, loadKg, Math.min(run.most, model.cutter.max_depth_m), model.cutter.width_m, slope, soil);
    if (!perf) { hindered = true; passed.lanes_too_hard++; continue; }
    const strip = run.to > run.from;
    const bite = {
      kind: 'dig', rule: 2, x: from[0], z: from[1], ...(strip && { x2: to[0], z2: to[1] }), radius: plan.radius,
      depth: Math.max(1e-5, Math.floor(perf.depth * 1e5) / 1e5),
      ...(plan.rect && { rect: plan.rect }),
      ...(step.height_m === undefined ? { target_depth_m: step.depth_m } : { height_m: step.height_m }),
      ...(ramped && { ramp: [plan.side, grade, 1] }),
    };
    ground.spread(bite);
    const box = biteBounds(bite);
    if (!site.land.mayWork(owner, box)) { rights = box; continue; }
    // The strip itself, inside the rectangle: where a crew mate must not be
    // standing, and what nobody else's cut may be about to touch.
    const core = [Math.min(from[0], to[0]) - plan.radius, Math.min(from[1], to[1]) - plan.radius,
      Math.max(from[0], to[0]) + plan.radius, Math.max(from[1], to[1]) + plan.radius];
    // Nothing is cut outside the rectangle, so a machine at a lane's mouth is in nobody's way.
    if (plan.rect) for (let k = 0; k < 2; k++) {
      core[k] = Math.max(core[k], plan.rect[k]);
      core[k + 2] = Math.min(core[k + 2], plan.rect[k + 2]);
    }
    const held = site.held(thing, [core[0] - 0.5, core[1] - 0.5, core[2] + 0.5, core[3] + 0.5]);
    if (held) { wait(held.box, held.until); continue; }
    // Nothing may be standing there at any time until the cut has happened.
    const pass = t + Math.ceil(((run.to - run.from) / perf.speed_mps + 2) * 1000);
    const standing = site.protect(thing, box, t, core, pass);
    if (standing === 'passing' || standing === 'yield') { wait(box, t + 2000); continue; }
    if (standing) { hindered = true; passed.lanes_occupied++; continue; }
    // The pass carries the machine along the lane to where it stands for the
    // end of the strip. With variable-density ore loads, check both full-hopper
    // and current-load edges (including `stand`) so steep bench cuts are benched
    // cleanly rather than stalling `dig_blocked` at the lane mouth.
    const mouth = plan.point(lanes[j], -reach);
    const drivable = (toPos) => loaded.edge(mouth, toPos) > 0 && (loadKg === model.hopper_kg || test.edge(mouth, toPos) > 0);
    if (!drivable(stand)) { benched = true; passed.lanes_too_steep++; continue; }
    if (strip && !drivable(plan.point(lanes[j], run.to - reach))) {
      // Only part of the way: take the strip as far as the ground carries it.
      let reachable = run.from;
      while (reachable + 1 < run.to && drivable(plan.point(lanes[j], reachable + 1 - reach))) {
        reachable += 1;
        if (reachable % 3 === 0) yield;
      }
      if (reachable <= run.from) { benched = true; passed.lanes_too_steep++; continue; }
      const to2 = plan.point(lanes[j], reachable);
      const { spread_m, ...shorter } = bite;
      const cut = ground.spread({ ...shorter, x2: to2[0], z2: to2[1] });
      chosen = { j, run: { ...run, to: reachable }, bite: cut, perf, stand, strip, core };
      break;
    }
    chosen = { j, run, bite, perf, stand, strip, core };
    break;
  }

  // A machine never waits down in the cut, where it would be in the way of the
  // lanes beside it: it backs out to its lane's mouth and waits there.
  const waitOutside = function* (hold) { return outside ? hold : yield* leave({ skip: true }); };
  if (!chosen) {
    if (busy) return yield* waitOutside({ wait: 'reserved', box: busy.box, until: busy.until });
    // A pit is finished when all that is left is the bench along its own
    // walls. Ground too steep to enter anywhere is a different matter.
    const steep = benched && !(work.lane < 0 && finished > 0);
    const stop = rights ? 'no_rights' : hindered || steep ? 'dig_blocked' : 'nothing_to_dig';
    const detail = stop === 'no_rights' ? rightsDetail(rights) : stop === 'dig_blocked' ? { lanes: lanes.length, ...passed, ...shutCauses(work.shut, 'lanes_shut_'),
      cutter_width_m: model.cutter.width_m, cutter_max_depth_m: model.cutter.max_depth_m } : undefined;
    return yield* leave(work.dug ? { advance: true } : { stop, ...(detail && { detail }) });
  }

  const { j, run, perf, stand } = chosen;
  let { bite } = chosen;
  const c = lanes[j], entry = plan.point(c, -reach);
  const inLane = Math.abs(here.c - c) <= NEAR_M;
  if (distance(state.pos, stand) > NEAR_M) {
    // Not at the start of the strip. In the lane, or at its mouth: drive straight
    // to it. Elsewhere in the cut: reverse out first. Outside: go to the mouth.
    if (inLane && here.s <= run.from - reach + NEAR_M && here.s >= -reach - NEAR_M) {
      const leg = loaded.edge(state.pos, stand) > 0 && test.leg(state, stand, t);
      if (leg && distance(leg.end.pos, stand) <= NEAR_M) {
        work.lane = j;
        return { current: leg };
      }
      if (leg) return { stop: 'no_charge' };
      work.shut = { ...work.shut, [j]: { cause: 'not_drivable' } };
      return outside ? { skip: true } : yield* leave({ skip: true });
    }
    if (!outside) return yield* leave({ skip: true });
    const move = yield* drive(site, thing, model, entry, t, true);
    if (move.stop === 'no_path' || move.stop === 'no_entry') {
      thing.work = { ...thing.work, route: null, travel: 0, shut: { ...work.shut, [j]: noWay(entry, move) } };
      return { skip: true };
    }
    return move;
  }

  // At the strip. Cut it in one pass, or as much of it as the hopper takes.
  yield;
  const massRoom = Math.max(0, model.hopper_kg - loadKg);
  const editMass = (e) => massOf(e.soil, e.ore);
  let edit = site.prepare(bite);
  if (edit.volume_m3 > space || editMass(edit) > massRoom + EPS) {
    yield;
    // More than the hopper holds by volume or mass: a shorter strip, capped at the room left.
    const ratio = Math.min(
      edit.volume_m3 > 0 ? space / edit.volume_m3 : 1,
      editMass(edit) > 0 ? massRoom / editMass(edit) : 1,
    );
    let cap = Math.max(0, Math.min(space, edit.volume_m3 * ratio));
    if (chosen.strip) {
      const length = Math.max(CELL_M, Math.floor((run.to - run.from) * ratio / CELL_M) * CELL_M);
      const to = plan.point(c, run.from + length);
      const { spread_m, ...shorter } = bite;
      bite = ground.spread({ ...shorter, x2: to[0], z2: to[1], cap_m3: cap });
      if (!site.land.mayWork(owner, biteBounds(bite))) return { stop: 'no_rights', detail: rightsDetail(biteBounds(bite)) };
    } else bite = { ...bite, cap_m3: cap };
    edit = site.prepare(bite);
    // Refine cap_m3 when spatial/depth mineral density variation leaves mass off target.
    for (let k = 0; k < 3 && edit.volume_m3 > EPS; k++) {
      const em = editMass(edit);
      if (em <= massRoom + EPS && (edit.volume_m3 < cap - EPS || massRoom - em <= 1e-6)) break;
      cap = Math.max(0, Math.min(space, edit.volume_m3 * (massRoom / em)));
      bite = { ...bite, cap_m3: cap };
      edit = site.prepare(bite);
    }
  }
  if (edit.volume_m3 <= EPS) {
    work.shut = { ...work.shut, [j]: { cause: 'nothing_left' } };
    return { skip: true };
  }
  const length = bite.x2 === undefined ? 0 : distance([bite.x, bite.z], [bite.x2, bite.z2]);
  const seconds = Math.max(length / perf.speed_mps, edit.volume_m3 / perf.m3PerSecond);
  const energy = perf.Wh_per_m3 * perf.m3PerSecond * seconds;
  if (state.battery_Wh < energy) return { stop: 'no_charge' };
  const duration = minDuration(seconds);
  // The ground this cut and its slump touch must be nobody else's until it lands.
  const taken = site.reserve(thing, edit.reads, t + duration);
  if (taken === 'plan_boundary') return { wait: taken };
  if (taken) {
    work.lane = -1;
    return yield* waitOutside({ wait: 'reserved', box: taken.box, until: taken.until });
  }
  const end = plan.point(c, run.from + length - reach);
  Object.assign(work, { lane: (j + 1) % lanes.length, phase: 'back', dug: true, travel: 0, route: null, shut: null });
  const nextOre = edit.ore ? addOre(stateOre(state) ?? emptyOre(), edit.ore) : state.ore ?? null;
  return { current: segment('dig', t, duration, state, withOre({
    ...state, pos: length ? end : state.pos, heading: plan.heading, battery_Wh: state.battery_Wh - energy,
    soil: state.soil.map((v, i) => v + edit.soil[i]),
  }, nextOre), { bite }), edit };
}

export function* dump(site, thing, model, step, t) {
  const { state } = thing, owner = thing.owner.id, ground = site.ground;
  const volume = volumeOf(state.soil);
  if (volume <= EPS) return { advance: true };
  const centre = step.pos, radius = step.radius_m ?? PROGRAM_LIMITS.dump_default_radius_m;
  const reach = radiusOf(thing, model) + 1.3;
  const share = Math.min(1, DUMP_BITE_M3 / volume);
  const soil = state.soil.map((v) => v * share);
  const currentOre = stateOre(state);
  const split = currentOre ? takeOreShare(currentOre, share) : null;
  const biteOre = split ? sanitizeOre(split.taken) : null;
  const work = thing.work ??= {};
  const pile = (x, z) => ground.heightAt(x, z) - ground.virginHeightAt(x, z);
  const { seconds } = unloadCost(model, soil, biteOre);
  const lands = t + minDuration(seconds);

  const BEARINGS = Math.max(12, Math.min(72, Math.ceil(2 * Math.PI * radius / BEARING_M)));
  if (!work.dump) {
    const away = distance(state.pos, centre) > EPS ? Math.atan2(state.pos[1] - centre[1], state.pos[0] - centre[0]) : 0;
    const start = Math.round(away / (2 * Math.PI / BEARINGS));
    let rights = 0, tried = 0, busy = null;
    const sides = { sides_piled_full: 0, sides_occupied: 0, sides_no_stand: 0 };
    for (let k = 0; k < BEARINGS && !work.dump; k++) {
      // Nearest side first, then alternately either way round the pile.
      const index = ((start + (k % 2 ? (k + 1) / 2 : -k / 2)) % BEARINGS + BEARINGS) % BEARINGS;
      if (work.full?.[index]) continue;
      if (k && k % 4 === 0) yield;
      tried++;
      const a = index * 2 * Math.PI / BEARINGS, ux = Math.cos(a), uz = Math.sin(a);
      // The toe: the first bare ground going out from the centre.
      let toe = 0;
      while (toe <= radius && pile(centre[0] + toe * ux, centre[1] + toe * uz) > 0.05) toe += 0.5;
      if (toe > radius - 1) { sides.sides_piled_full++; continue; }
      const at = Math.max(0, toe - 0.25);
      const p = [centre[0] + at * ux, centre[1] + at * uz], q = [p[0] + reach * ux, p[1] + reach * uz];
      const bite = ground.spread({ kind: 'dump', rule: 2, x: p[0], z: p[1], soil });
      const box = biteBounds(bite);
      if (!site.land.mayWork(owner, box)) { rights++; continue; }
      const held = site.held(thing, box);
      if (held) { if (!busy || held.until < busy.until) busy = held; continue; }
      const standing = site.protect(thing, box, t, [p[0] - 1.5, p[1] - 1.5, p[0] + 1.5, p[1] + 1.5], lands + 60000);
      if (standing === 'passing') { busy ??= { box, until: t + 2000 }; continue; }
      if (standing) { sides.sides_occupied++; continue; }
      if (!site.land.mayEnter(owner, q[0], q[1])) { sides.sides_no_stand++; continue; }
      work.dump = { p, q, index };
    }
    if (!work.dump && busy) {
      // Every side is taken by the owner's other machines. Stand back from the
      // pile so as not to be in their way, and wait for a side to come free.
      const span = distance(state.pos, centre), clear = radius + reach + 4;
      if (span < clear - 0.5) {
        const out = span > EPS ? [centre[0] + (state.pos[0] - centre[0]) * clear / span, centre[1] + (state.pos[1] - centre[1]) * clear / span] : [centre[0] + clear, centre[1]];
        const move = yield* drive(site, thing, model, out, t, true);
        if (move.current) return move;
      }
      return { wait: 'reserved', box: busy.box, until: busy.until };
    }
    if (!work.dump) {
      const stop = tried && rights === tried ? 'no_rights' : 'dump_full';
      // Sides shut on earlier tries are not tried again: say why they were.
      return { stop, detail: { pos: centre, radius_m: radius, sides: BEARINGS, sides_tried: tried, sides_off_your_land: rights, ...sides,
        sides_shut: Object.keys(work.full ?? {}).length, ...shutCauses(work.full, 'sides_shut_'),
        ...(stop === 'no_rights' && ownLand(site, owner, centre)) } };
    }
  }

  const { p, q, index } = work.dump;
  const shut = (why) => {
    thing.work = { full: { ...work.full, [index]: why } };
    return { skip: true };
  };
  if (distance(state.pos, q) > 0.3) {
    const move = yield* drive(site, thing, model, q, t, true);
    return move.stop === 'no_path' || move.stop === 'no_entry' ? shut(noWay(q, move)) : move;
  }
  const bite = ground.spread({ kind: 'dump', rule: 2, x: p[0], z: p[1], soil, ...(biteOre && { ore: biteOre }) });
  const box = biteBounds(bite);
  if (!site.land.mayWork(owner, box)) return shut({ cause: 'off_your_land' });
  // Look again now that the load is about to tip: someone may have come to
  // stand here since this side was chosen.
  const standing = site.protect(thing, box, t, [p[0] - 1.5, p[1] - 1.5, p[0] + 1.5, p[1] + 1.5], lands);
  if (standing === 'passing') return { wait: 'reserved', box, until: t + 2000 };
  if (standing) return shut({ cause: 'occupied' });
  const taken = site.reserve(thing, box, lands);
  if (taken === 'plan_boundary') return { wait: taken };
  if (taken) return { wait: 'reserved', box: taken.box, until: taken.until };
  const edit = site.prepare(bite);
  if (edit.volume_m3 <= EPS) return shut({ cause: 'nothing_left' });
  const cost = unloadCost(model, edit.soil, edit.ore);
  if (state.battery_Wh < cost.energy) return { stop: 'no_charge' };
  thing.work = { full: work.full };
  const nextSoil = state.soil.map((v, i) => Math.max(0, v - edit.soil[i]));
  const nextOre = !currentOre || volumeOf(nextSoil) <= 1e-12 ? null
    : edit.ore && biteOre ? addOre(split.remaining, subtractOre(biteOre, edit.ore))
    : takeOreShare(currentOre, Math.min(1, edit.volume_m3 / volume)).remaining;
  return { current: segment('dump', t, lands - t, state, withOre({
    ...state, heading: headingTo(state.pos, p), battery_Wh: state.battery_Wh - cost.energy,
    soil: nextSoil,
  }, nextOre), { bite }), edit };
}

export const DIG_LIMITS = { ramp_share: RAMP_SHARE, dump_bite_m3: DUMP_BITE_M3, repose_tan: TAN };
