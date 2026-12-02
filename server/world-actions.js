import { MARS } from '../shared/constants.js';
import { biteBounds, CELL_M, MAX_BITE_RADIUS_M } from '../shared/ground.js';
import { digPerformance, driveRates, EPS, hopperSpace, massOf, MAX_TRACTION_USE, MIN_SPEED, slopeLimit, soilDensity, stability, volumeOf } from '../shared/sim/model.js';
import { PROGRAM_LIMITS } from '../shared/sim/program.js';
import { distance, intersectsCircle, ROUTE_LIMITS } from '../shared/sim/route.js';
import { planIndex, publicState } from '../shared/sim/state.js';
import { bounds } from './world-space.js';
import { charge, isBank } from './world-power.js';
import { DRIVE_LEG_M, searchLocalRoute, searchSiteRoute, SITE_ROUTE_M } from './world-reach.js';
import { fabricatorPlot, isFabricator } from './world-fab.js';
import { dig, dump, entrySide, stripSoil } from './world-dig.js';
import { grade, sinter, stockpile } from './world-works.js';

const CACHED_EDGE_M = 12; // An 8 m grid diagonal fits. The tiles to check stay few.
const STRIDES_PER_SLICE = 16;
const complete = (steps) => {
  let result;
  do { result = steps.next(); } while (!result.done);
  return result.value;
};
const TRAVEL_LIMIT_M = 4096;
const LOCAL_ROUTE_BUDGET = { maxExpansions: 448, maxSamples: 15000 };
// Seconds to move a cubic metre out of a hopper, by tipping or by transfer.
export const UNLOAD_S_PER_M3 = 4;
// Height a transfer or a dump lifts the soil through.
const LIFT_M = 1.5;
export const minDuration = (seconds) => Math.max(50, Math.ceil(seconds * 1000));
const MIN_FEED_M3 = minDuration(0) / (1000 * UNLOAD_S_PER_M3);
export const pointToward = (a, b, f) => (f === 1 ? b : a.map((x, i) => x + (b[i] - x) * f)).map((x) => x || 0);
export const approach = (from, target, gap, span = distance(from, target)) =>
  span > EPS ? pointToward(target, from, gap / span) : [target[0] + gap, target[1]];
export const radiusOf = (thing, model) => thing.kind === 'placement'
  ? model.structure_radius_m : thing.deployed ? model.radius_m : Math.min(3, model.stowed_radius_m);
export const segment = (kind, t0, duration, start, end = start, details = {}) =>
  ({ kind, t0, t1: t0 + duration, start, end, ...details });
export const headingTo = (from, to) => Math.round(-Math.atan2(to[1] - from[1], to[0] - from[0]) * 18000 / Math.PI) / 100 || 0;

export function hitsBox(pos, r, box) {
  const x = Math.max(box[0], Math.min(box[2], pos[0]));
  const z = Math.max(box[1], Math.min(box[3], pos[1]));
  return distance(pos, [x, z]) < r;
}

// Power access belongs to the bank and the plot it stands on. That plot must
// belong to the socket operator or to the owner who rented out the bank.
function powerPlot(site, thing, source) {
  if (!source || source.owner.id === site.founder || source.owner.name === 'PUBLIC' ||
      !isBank(source, site.model(source.design_id))) return null;
  const owner = source.owner.id, own = owner === thing.owner.id;
  const plot = site.land.at(...source.state.pos).find((p) => p.kind === 'plot' && p.owner.id !== thing.owner.id);
  if (!plot) return null;
  if (own ? plot.owner.id === site.lessor?.(source.id) : plot.owner.id === owner) return plot;
  return null;
}

export function powerVisit(site, thing, sourceId, time, kind = 'charge', wanted) {
  if (kind !== 'charge' && kind !== 'discharge') return null;
  const source = site.things.get(sourceId), plot = powerPlot(site, thing, source);
  if (!plot) return null;
  let order;
  if (source.owner.id !== thing.owner.id) {
    if (kind === 'charge' && site.socket?.(thing.owner.id, source, time) == null) return null;
    if (kind === 'discharge') {
      order = site.energyDelivery?.(thing.owner.id, source, time, wanted ?? thing.work?.energy_order_id)?.tag.id;
      if (!order || thing.work?.energy_order_id !== undefined && thing.work.energy_order_id !== order) return null;
    }
  }
  return { source: sourceId, plot: plot.id, kind, ...(order && { order }) };
}

export function deliveryQuote(site, giver, bin, time, soil, order) {
  if (giver.kind !== 'machine' || !bin?.deployed || bin.designHold || bin.booksHold || bin.kind !== 'placement' || bin.owner.id === giver.owner.id ||
    !(site.model(bin.design_id).hopper_m3 > 0)) return null;
  const quote = site.delivery?.(giver.owner.id, bin, time, order, soil);
  const volume = volumeOf(soil);
  if (!Number.isFinite(quote?.m3) || quote.m3 <= 0 || quote.tag?.id == null || volume <= EPS ||
    volume - quote.m3 > 4 * Number.EPSILON * quote.m3) return null;
  const wanted = quote.tag?.soil;
  if (wanted === 'dust' && soil[1] > 0 || wanted === 'regolith' && soil[0] > 0) return null;
  return quote;
}

function deliveryPlot(site, thing, bin) {
  if (bin?.kind !== 'placement' || !bin.deployed || bin.designHold || bin.booksHold) return null;
  const plot = isFabricator(bin, site.model(bin.design_id)) ? fabricatorPlot(site, bin)
    : site.land.at(...bin.state.pos).find((p) => p.kind === 'plot' && p.owner.id === bin.owner.id);
  return plot?.owner.id !== thing.owner.id ? plot : null;
}

export function stepVisit(site, thing, sourceId, time, kind, order) {
  if (kind !== 'transfer') return powerVisit(site, thing, sourceId, time, kind, order);
  const bin = site.things.get(sourceId), plot = deliveryPlot(site, thing, bin);
  if (!plot) return null;
  const wanted = order ?? thing.work?.delivery_order_id;
  if (bin.owner.id === thing.owner.id) {
    // The renter's load stays within their own stock. The plot admission is
    // limited to the rented fabricator's transfer range.
    return wanted === undefined && volumeOf(thing.state.soil) > EPS ? { source: sourceId, plot: plot.id, kind } : null;
  }
  const quote = deliveryQuote(site, thing, bin, time, thing.state.soil, wanted);
  return quote ? { source: sourceId, plot: plot.id, kind, order: quote.tag.id } : null;
}

export const powerQueue = (reason) => reason === 'charger_queue' || reason === 'bank_queue';

export function standingVisit(thing, leg) {
  if (['charge', 'discharge', 'transfer'].includes(leg?.kind) || leg?.kind === 'waiting' && powerQueue(leg.reason)) {
    return thing.visit;
  }
}

export function mayStand(site, thing, model, pos, visit, lessor = site.lessor?.(thing.id)) {
  const radius = radiusOf(thing, model);
  const source = visit && site.things.get(visit.source);
  const delivery = visit?.kind === 'transfer';
  const plot = source && (delivery ? deliveryPlot(site, thing, source) : powerPlot(site, thing, source));
  const range = delivery ? PROGRAM_LIMITS.transfer_range_m : PROGRAM_LIMITS.charge_range_m;
  const inRange = plot && plot.id === visit.plot &&
    distance(pos, source.state.pos) <= radius + radiusOf(source, site.model(source.design_id)) + range;
  return site.land.mayEnter(thing.owner.id, ...pos, radius, inRange ? plot.id : undefined, lessor);
}

// What stops a straight drive: a fixed placement's keep-out, a parcel closed
// to this owner, and another owner's work area. Machines never stop machines.
export function blockedRoute(site, thing, radius, from, to, escape = true, visitPlot, lessor) {
  const box = bounds(from, to, radius), owner = thing.owner?.id;
  if (site.edits.entries.size && site.edits.query(box, thing.id, (holder) =>
    site.things.get(holder)?.owner.id !== owner && site.overlapsLease(holder, box))) return true;
  if (site.land.blocks(owner, from, to, radius, visitPlot, lessor)) return true;
  if (!site.space.entries.size) return false;
  return site.space.query(box, thing.id, ({ center, r }) => {
    const clearance = radius + r;
    if (!intersectsCircle(from, to, ...center, clearance)) return false;
    // Allow an object that started in an overlap to move away from its centre.
    const away = (from[0] - center[0]) * (to[0] - from[0]) + (from[1] - center[1]) * (to[1] - from[1]);
    return !(escape && distance(from, center) < clearance && away >= 0 && distance(to, center) > distance(from, center));
  });
}

// Where a machine touches the ground: the rectangle its wheels span, turned
// to its heading, with a quarter of a metre to spare. Something with no
// wheels, or still stowed, is taken as a disc.
const SPARE_M = 0.25;
export const FOOTING_PAD_M = 3.5;
const wheelFootprints = new WeakMap();

function wheelFootprint(thing, model) {
  if (thing.kind !== 'machine' || !thing.deployed || !(model.wheelbase_m > 0) || !(model.track_m > 0)) return null;
  let footprint = wheelFootprints.get(model);
  if (!footprint) {
    const wheel = model.wheel_radius_m + SPARE_M;
    const half = model.track_m / 2 + Math.max(...model.wheels.map((w) => w.width)) / 2 + SPARE_M;
    const rear = model.axles[0] - wheel, front = model.axles[1] + wheel;
    footprint = { rear, front, half, radius: Math.hypot(Math.max(Math.abs(rear), Math.abs(front)), half) };
    wheelFootprints.set(model, footprint);
  }
  return footprint;
}

export function footingRadius(thing, model) {
  return wheelFootprint(thing, model)?.radius ?? radiusOf(thing, model) + SPARE_M;
}

export function standsIn(pos, heading, thing, model, box) {
  const footprint = wheelFootprint(thing, model);
  if (!hitsBox(pos, footprint?.radius ?? radiusOf(thing, model) + SPARE_M, box)) return false;
  if (!footprint) return true;
  const a = heading * Math.PI / 180, ux = Math.cos(a), uz = -Math.sin(a);
  const { rear: s0, front: s1, half } = footprint;
  // Separating axes: the box's own were tried by the disc test's bounds; now the rectangle's.
  let alongLo = Infinity, alongHi = -Infinity, acrossLo = Infinity, acrossHi = -Infinity;
  for (const [x, z] of [[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]]]) {
    const dx = x - pos[0], dz = z - pos[1], s = dx * ux + dz * uz, c = dz * ux - dx * uz;
    if (s < alongLo) alongLo = s;
    if (s > alongHi) alongHi = s;
    if (c < acrossLo) acrossLo = c;
    if (c > acrossHi) acrossHi = c;
  }
  if (alongLo > s1 || alongHi < s0 || acrossLo > half || acrossHi < -half) return false;
  // And the box's axes against the rectangle's corners.
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const [s, c] of [[s0, -half], [s1, -half], [s1, half], [s0, half]]) {
    const x = pos[0] + s * ux - c * uz, z = pos[1] + s * uz + c * ux;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
  }
  return x0 <= box[2] && x1 >= box[0] && z0 <= box[3] && z1 >= box[1];
}

/**
 * A placement, or a machine that will be standing still at any time from t to
 * `until`, with its footprint in the box and the right to stand there.
 * A machine's plan says
 * where it will stand: in each segment that does not move it, and where its
 * plan ends, which is where it holds until it has another. Returns 'fixed',
 * 'passing' (one of the owner's own machines at work, which will move on),
 * 'yield' (one that is itself waiting: of two crew mates in each other's way
 * the one with the lower ID goes elsewhere, the other waits) or null.
 */
export function protectedIn(site, thing, box, t, core = box, until = t) {
  if (site.space.entries.size && site.space.query(box, thing.id, ({ center, r }) => hitsBox(center, r, box))) return 'fixed';
  const reach = bounds(box.slice(0, 2), box.slice(2), FOOTING_PAD_M);
  let found = null;
  const check = (id) => {
    const other = site.things.get(id);
    if (!other || other.kind !== 'machine') return false;
    const model = site.model(other.design_id);
    const plan = other.resume ? [] : other.plan ?? [];
    // One of the owner's own machines at work will move on, and only counts
    // where the soil is actually cut or tipped. Anything else stays put, and
    // keeps everything the bite could disturb clear.
    const passing = other.owner.id === thing.owner.id && other.program && other.state.battery_Wh > EPS;
    const area = passing ? core : box;
    // A crew mate standing where this machine stands is in its queue, not in its way.
    const hit = (state, visit) => !(passing && distance(state.pos, thing.state.pos) < 0.5) &&
      standsIn(state.pos, state.heading, other, model, area) && mayStand(site, other, model, state.pos, visit);
    let standing = false, waiting = false;
    if (!plan.length || plan[0].t0 > t) standing = waiting = hit(other.state);
    for (let i = planIndex(plan, t); i < plan.length && !standing && plan[i].t0 <= until; i++) {
      const s = plan[i];
      const visit = s.t1 > t ? standingVisit(other, s) : undefined;
      if (s.start.pos !== s.end.pos || !hit(s.end, visit)) continue;
      standing = true;
      waiting = s.kind === 'waiting';
    }
    const finish = plan.at(-1);
    // A published approach can arrive at an authorised port before this bite
    // lands. A visit that finished charging or unloading has expired.
    if (!standing && finish && finish.t1 <= until) standing = hit(finish.end, finish.kind === 'drive' ? other.visit : null);
    if (!standing) return false;
    if (!passing) found = 'fixed';
    else if (found !== 'fixed') found = waiting && other.id > thing.id || found === 'yield' ? 'yield' : 'passing';
    return found === 'fixed';
  };
  if (!site.positions.query(reach, thing.id, check) && site.wideFootings?.entries.size) {
    site.wideFootings.query(box, thing.id, check);
  }
  return found;
}

/**
 * Ground under a machine: its four wheel contacts, their mean height, and the
 * pitch and roll they give it, for a machine at [x, z] heading along the unit
 * vector [ux, uz].
 */
function stance(ground, model, x, z, ux, uz, out) {
  const [rear, front] = model.axles, half = model.track_m / 2;
  const fl = out.fl = ground.heightAt(x + front * ux - half * uz, z + front * uz + half * ux);
  const fr = out.fr = ground.heightAt(x + front * ux + half * uz, z + front * uz - half * ux);
  const rl = out.rl = ground.heightAt(x + rear * ux - half * uz, z + rear * uz + half * ux);
  const rr = out.rr = ground.heightAt(x + rear * ux + half * uz, z + rear * uz - half * ux);
  out.height = (fl + fr + rl + rr) / 4;
  out.pitch = (fl + fr - rl - rr) / (2 * (front - rear));
  out.roll = (fl + rl - fr - rr) / (4 * half);
  return out;
}

// The highest step a wheel climbs, pushed or pulled by the other axle. With the
// load shared equally by the axles and every wheel using up to MAX_TRACTION_USE
// of the grip mu, the wheel's contact on the step's edge may lean back from the
// vertical by up to twice the friction angle: h = r (1 - cos 2 atan mu) = r 2 mu^2 / (1 + mu^2).
function wheelStep(model, loadKg, material) {
  const mu = MAX_TRACTION_USE * (driveRates(model, loadKg, material)(0).grip ?? 0);
  return model.wheel_radius_m * 2 * mu * mu / (1 + mu * mu);
}

// Spacing of the ground read under a machine's belly: the lattice's own.
const BELLY_M = CELL_M;
// A wheel follows the ground down by its suspension's droop, which on the
// browser's range is 0.63 of a travel of 0.36 of its radius (rover/physics.js).
// Four contacts stand off the plane they set by a quarter of their twist, so a
// twist of more than four droops lifts a wheel off the ground.
const TWIST_R = 4 * 0.63 * 0.36;

// What a design can do with a given load on each kind of ground, worked out once and kept.
const abilities = new WeakMap();
function ability(model, loadKg) {
  let byLoad = abilities.get(model);
  if (!byLoad) abilities.set(model, byLoad = new Map());
  let found = byLoad.get(loadKg);
  if (!found) {
    if (byLoad.size >= 64) byLoad.clear();
    found = { tip: stability(model, loadKg), on: new Map() };
    byLoad.set(loadKg, found);
  }
  return found;
}

function surfaceAbility(found, model, loadKg, material) {
  let on = found.on.get(material);
  if (!on) {
    // Most strides of a route are at the grade of the one before.
    const rate = driveRates(model, loadKg, material);
    let last = NaN, value;
    const flat = rate(0);
    on = { rate: (grade) => grade === last ? value : (value = rate(last = grade)),
      limit: slopeLimit(model, loadKg, material) * 0.98, rolling: flat.rolling ?? 0 };
    found.on.set(material, on);
  }
  return on;
}

/**
 * Tests and costs of straight legs for one machine with its present load.
 * Everywhere it goes, dug or not, the machine is stood on its wheel contacts:
 * the path's grade is the rise of their mean height, and the pitch and roll
 * they give it must be inside what the design can take with that load (from
 * its track, wheelbase and centre of mass). Across a slope the wheels must
 * also hold the machine sideways, so the grade and the roll together may not
 * ask more of the ground than the steepest climb does.
 * A deployed machine is held to what each part of it meets as well, so that a
 * long one cannot get its mean over a short bank: each axle (the mean of its
 * two contacts) climbs no steeper than the machine can over any two strides, no
 * wheel rises or drops by more than a step it can climb in one stride
 * (wheelStep), the chassis
 * twists no more than the suspension can follow (TWIST_R), and the ground
 * between the axles, along the middle and both wheel tracks, stays under the
 * belly: the line joining the axles' contacts raised by the ground clearance.
 */
export function legs(site, thing, model, loadKg = publicState(thing.state).load_kg, blockedLeg = null) {
  const radius = radiusOf(thing, model);
  const can = ability(model, loadKg), tip = can.tip;
  const wheeled = model.wheelbase_m > 0 && model.track_m > 0;
  const ground = site.ground, edge = site.provider.bounds;
  const surface = (x, z) => site.onRoad?.(x, z) ? 'graded' : ground.materialAt(x, z);
  // Nothing drives on the ice or off the edge of the terrain. The machine's
  // middle is judged by what lies there now, its rim by the site's own ground.
  const inside = (x, z) => x >= edge[0] && x <= edge[2] && z >= edge[1] && z <= edge[3];
  const rim = (x, z) => inside(x, z) && ground.baseMaterialAt(x, z) !== 'ice';
  const allowed = (x, z) => inside(x, z) && ground.materialAt(x, z) !== 'ice' &&
    rim(x - radius, z) && rim(x + radius, z) && rim(x, z - radius) && rim(x, z + radius);
  const pose = { height: 0, pitch: 0, roll: 0, fl: 0, fr: 0, rl: 0, rr: 0 };
  // Something stowed is stood on its wheels as before, and no more.
  const strict = wheeled && thing.deployed;
  const [rear, front] = model.axles, half = model.track_m / 2, base = front - rear, clearance = model.clearance_m ?? 0;
  const twist = TWIST_R * model.wheel_radius_m;
  // The ground along the middle and both wheel tracks, read every BELLY_M down
  // the leg from `from` along [dx, dz] once, however many strides stand over it.
  let from = null, dx = 0, dz = 0, k0 = 0, filled = 0, profile = new Float64Array(0);
  // How far the ground between the axles rises above the line joining their
  // contacts (as they are in `pose`), at the most, with the machine's middle
  // `along` metres down the leg.
  function belly(along) {
    const lo = Math.max(k0, Math.ceil((along + rear) / BELLY_M)), hi = Math.floor((along + front) / BELLY_M);
    for (; filled <= hi; filled++) {
      const d = filled * BELLY_M, x = from[0] + d * dx, z = from[1] + d * dz, o = 3 * (filled - k0);
      profile[o] = ground.heightAt(x - half * dz, z + half * dx);
      profile[o + 1] = ground.heightAt(x, z);
      profile[o + 2] = ground.heightAt(x + half * dz, z - half * dx);
    }
    const { fl, fr, rl, rr } = pose, left = fl - rl, right = fr - rr;
    let worst = -Infinity;
    for (let k = lo; k <= hi; k++) {
      const f = (k * BELLY_M - along - rear) / base, o = 3 * (k - k0);
      const l = profile[o] - rl - f * left, c = profile[o + 1] - (rl + rr + f * (left + right)) / 2, r = profile[o + 2] - rr - f * right;
      worst = Math.max(worst, l, c, r);
    }
    return worst;
  }
  // Boulders the terrain says no vehicle drives over (the same stones, with the same
  // spheres, that stop a rover in the browser). A provider without stones has none.
  const stonesIn = site.provider.obstacles;

  // Walk a leg in half-metre strides. `visit(grade, stride, on, i, steps)` may end it early by returning false.
  function* walk(a, b, visit, sliced) {
    const length = distance(a, b), steps = Math.max(1, Math.ceil(length / ROUTE_LIMITS.sample_m));
    const stride = length / steps, ux = (b[0] - a[0]) / length, uz = (b[1] - a[1]) / length;
    site.meter && (site.meter.work += 16 * steps);
    // The stones along the leg, asked for once. One the machine already stands against does
    // not hold it: like everything else here, it may always leave the spot it is on.
    let stones = null;
    if (stonesIn) {
      const near = stonesIn(Math.min(a[0], b[0]) - radius, Math.min(a[1], b[1]) - radius, Math.max(a[0], b[0]) + radius, Math.max(a[1], b[1]) + radius);
      for (const s of near) if (Math.hypot(s.x - a[0], s.z - a[1]) >= s.radius + radius) (stones ??= []).push(s);
    }
    // A machine may always leave the spot it is on, however it sits there, and
    // if its belly is aground or its frame twisted there it may drive off no worse.
    let prev = wheeled ? stance(ground, model, a[0], a[1], ux, uz, pose).height : ground.heightAt(a[0], a[1]), taken = 1;
    let pfl = pose.fl, pfr = pose.fr, prl = pose.rl, prr = pose.rr, aground = clearance, twisted = twist;
    // Each axle's two contacts added, as they were two strides back (or at the start).
    let front2 = pfl + pfr, rear2 = prl + prr;
    if (strict) {
      from = a, dx = ux, dz = uz, k0 = filled = Math.ceil(rear / BELLY_M);
      const need = 3 * (Math.floor((length + front) / BELLY_M) - k0 + 2);
      if (profile.length < need) profile = new Float64Array(Math.max(need, 2 * profile.length));
      aground = Math.max(clearance, belly(0)) + 1e-6;
      twisted = Math.max(twist, Math.abs(pfl - pfr - prl + prr)) + 1e-6;
    }
    for (let i = 1; i <= steps; i++, taken++) {
      if (sliced && i > 1 && (i - 1) % STRIDES_PER_SLICE === 0) yield 0;
      const x = a[0] + ux * stride * i, z = a[1] + uz * stride * i;
      if (!allowed(x, z)) return -taken;
      if (stones) for (const s of stones) if (Math.hypot(s.x - x, s.z - z) < s.radius + radius) return -taken;
      let y, roll = 0;
      if (wheeled) {
        stance(ground, model, x, z, ux, uz, pose);
        if (!(Math.abs(pose.pitch) <= tip.pitch) || !(Math.abs(pose.roll) <= tip.roll)) return -taken;
        y = pose.height;
        roll = pose.roll;
      } else y = ground.heightAt(x, z);
      const material = surface(x - ux * stride / 2, z - uz * stride / 2), on = surfaceAbility(can, model, loadKg, material);
      const grade = (y - prev) / stride;
      // Held on the slope in both directions at once.
      if (!Number.isFinite(grade) || Math.abs(grade) > on.limit ||
        roll && Math.hypot(on.rolling + Math.abs(grade), roll) > on.rolling + on.limit) return -taken;
      if (strict) {
        // Each axle rises or falls no faster than the machine climbs, over two strides
        // (a metre at most: a dug floor is that rough at a stride, and the machine is not
        // stopped by it). A wheel rises or drops by no more in a stride than that grade or
        // a step it can climb gives: the samples cannot tell a face from a step.
        const { fl, fr, rl, rr } = pose, rise = 2 * on.limit * stride, step = Math.max(on.step ??= wheelStep(model, loadKg, material), rise / 2);
        if (!(Math.abs(fl + fr - front2) <= 2 * rise) || !(Math.abs(rl + rr - rear2) <= 2 * rise) || !(Math.abs(fl - fr - rl + rr) <= twisted) ||
          !(Math.abs(fl - pfl) <= step) || !(Math.abs(fr - pfr) <= step) || !(Math.abs(rl - prl) <= step) || !(Math.abs(rr - prr) <= step) ||
          !(belly(stride * i) <= aground)) return -taken;
        front2 = pfl + pfr, rear2 = prl + prr;
        pfl = fl, pfr = fr, prl = rl, prr = rr;
      }
      if (visit && visit(grade, stride, on, i, steps) === false) return -taken;
      prev = y;
    }
    return taken;
  }

  function* edgeSteps(a, b, sliced = true) {
    return distance(a, b) <= EPS ? 1 : yield* walk(a, b, null, sliced);
  }

  function* legSteps(start, endPos, t, sliced = true) {
    const length = distance(start.pos, endPos);
    if (length <= EPS) return null;
    // A plan often drives the same leg again and again. Its time and energy are worked out once.
    const cache = site.legCache, key = cache && start.pos[0] + ',' + start.pos[1] + ',' + endPos[0] + ',' + endPos[1] + ',' + loadKg;
    const known = cache?.get(key);
    if (known && start.battery_Wh >= known.energy && !blockedLeg?.(start.pos, endPos)) {
      return segment('drive', t, minDuration(known.seconds), start, {
        ...start, pos: endPos, heading: headingTo(start.pos, endPos), battery_Wh: Math.max(0, start.battery_Wh - known.energy),
      });
    }
    let seconds = 0, energy = 0, end = endPos, short = false;
    const done = yield* walk(start.pos, endPos, (grade, stride, on, i, steps) => {
      const { speed_mps, Wh_per_m } = on.rate(grade);
      if (speed_mps < MIN_SPEED) return false;
      const available = Math.min(stride, Math.max(0, start.battery_Wh - energy) / Wh_per_m);
      seconds += available / speed_mps;
      energy += Wh_per_m * available;
      if (available < stride) {
        end = pointToward(start.pos, endPos, (i - 1 + available / stride) / steps);
        short = true;
        return false;
      }
    }, sliced);
    if (done < 0 && !short || distance(start.pos, end) <= EPS) return null;
    if (!short) cache?.set(key, { seconds, energy });
    return segment('drive', t, minDuration(seconds), start, {
      ...start, pos: end, heading: headingTo(start.pos, end), battery_Wh: Math.max(0, start.battery_Wh - energy),
    });
  }
  return {
    radius, loadKg, allowed, edgeSteps, legSteps,
    // The local shared search and landing checks also use the synchronous wheel test.
    edge: (a, b) => complete(edgeSteps(a, b, false)),
    leg: (start, end, t) => complete(legSteps(start, end, t, false)),
  };
}

// Work steps use a small local search. Slide the far end off a keep-out if
// a machine starts more than one local search away from its work.
function waypoint(site, owner, from, target, direct, lessor) {
  if (direct <= ROUTE_LIMITS.max_m) return target;
  for (const reach of [224, 248, 200, 176, 152, 128, 104]) {
    const p = pointToward(from, target, reach / direct);
    if (site.land.mayEnter(owner, p[0], p[1], 0, undefined, lessor) && !site.space.query([p[0], p[1], p[0], p[1]], null,
      ({ center, r }) => distance(center, p) < r)) return p;
  }
  return pointToward(from, target, 224 / direct);
}

export function* drive(site, thing, model, target, t, localWork = false, visit = null, destination) {
  const { state } = thing, owner = thing.owner.id;
  const lessor = site.lessor?.(thing.id) ?? null;
  const goals = destination && approachPoints(target, destination);
  if (goals) {
    const allowed = goals.filter((p) => mayStand(site, thing, model, p, visit, lessor));
    if (!allowed.length) return { stop: 'no_entry' };
    goals.splice(0, goals.length, ...allowed);
    target = goals[0];
  } else if (!mayStand(site, thing, model, target, visit, lessor)) return { stop: 'no_entry' };
  const direct = distance(state.pos, target);
  if (direct <= EPS) return { advance: true };
  if (!model.drive_W || !model.wheels.length) return { stop: 'blocked' };
  if (state.battery_Wh <= EPS) return { stop: 'no_charge' };
  const travel = thing.work?.travel ?? 0;
  if (localWork && travel > TRAVEL_LIMIT_M) return { stop: 'no_path' };
  // A machine does not go and stand where a cut or a load is about to land. It
  // waits where it is until that has happened. (Inside its own work a crew
  // keeps clear by the lanes and sides it takes.)
  const pending = !localWork && site.pendingAt?.(thing, target, footingRadius(thing, model));
  if (pending) return { wait: 'reserved', box: pending.box, until: pending.until };
  const test = legs(site, thing, model), radius = test.radius;
  const nearFixed = (p, extra = 0) => site.space.query(bounds(p, p, radius + extra), thing.id,
    ({ center, r }) => distance(p, center) < r + radius + extra);
  const clearTarget = (p) => test.allowed(...p) && !nearFixed(p);
  const stands = (p) => mayStand(site, thing, model, p, visit, lessor);
  if (!localWork && !goals && direct > ROUTE_LIMITS.max_m && !clearTarget(target)) return { stop: 'no_path' };
  const blocked = (a, b) => blockedRoute(site, thing, radius, a, b, true, visit?.plot, lessor);
  const lead = direct <= DRIVE_LEG_M ? target : pointToward(state.pos, target, DRIVE_LEG_M / direct);
  const saved = thing.work?.route;
  const goal = saved?.[0] ?? lead;
  const straight = (saved?.length || localWork || direct <= ROUTE_LIMITS.max_m) &&
    !blocked(state.pos, goal) && (yield* test.legSteps(state, goal, t));
  if (straight) {
    const route = saved?.length && distance(straight.end.pos, saved[0]) <= EPS ? saved.slice(1) : saved;
    thing.work = { ...thing.work, travel: travel + distance(state.pos, straight.end.pos), route };
    return { current: straight };
  }
  if (!localWork && (direct > ROUTE_LIMITS.max_m || goals)) {
    function* takeRoute(route) {
      const first = route[0], leg = yield* test.legSteps(state, first, t);
      if (!leg) return { stop: 'no_path' };
      thing.work = { ...thing.work, route: route.slice(distance(leg.end.pos, first) <= EPS ? 1 : 0) };
      return { current: leg };
    }
    // Beyond the site window, aim for several staging points in the direction
    // of travel. A closed plot or a slope at one point needn't end the trip.
    let staging = goals ?? [target];
    if (direct > SITE_ROUTE_M) {
      if (!staging.some((p) => test.allowed(...p))) return { stop: 'no_path' };
      const next = pointToward(state.pos, target, 4096 / direct);
      const dx = (target[0] - state.pos[0]) / direct, dz = (target[1] - state.pos[1]) / direct;
      staging = [0, -256, 256, -512, 512].map((d) => [next[0] - d * dz, next[1] + d * dx])
        .filter((p) => mayStand(site, thing, model, p, null, lessor));
    }
    if (direct <= ROUTE_LIMITS.max_m) for (const port of staging) {
      const leg = distance(state.pos, port) <= DRIVE_LEG_M && !blocked(state.pos, port) && (yield* test.legSteps(state, port, t));
      if (leg) {
        thing.work = { ...thing.work, route: null };
        return { current: leg };
      }
      yield;
    }
    const reachable = staging.filter(clearTarget);
    if (!reachable.length) return { stop: 'no_path' };
    if (direct > ROUTE_LIMITS.max_m) {
      const to = reachable[0], route = [];
      const count = Math.ceil(distance(state.pos, to) / DRIVE_LEG_M);
      let from = state.pos;
      for (let i = 1; i <= count; i++) {
        const end = pointToward(state.pos, to, i / count);
        if (blocked(from, end) || (yield* test.edgeSteps(from, end)) <= 0) break;
        route.push(end);
        from = end;
        yield;
      }
      if (route.length === count) return yield* takeRoute(route);
    }
    const edge = function* (a, b) {
      if (a.some((v) => v % 8) || b.some((v) => v % 8) || site.ground.editedIn(bounds(a, b, radius + CELL_M))) {
        return yield* test.edgeSteps(a, b);
      }
      const key = thing.design_id + ':' + Number(thing.deployed) + ':' + test.loadKg + ':' + a.join() + ':' + b.join();
      const work = site.meter?.work ?? 0;
      const check = yield* site.reach.terrainEdge(key, () => test.edgeSteps(a, b));
      if (site.meter) site.meter.work = work + (distance(a, b) > EPS ? 16 * Math.ceil(distance(a, b) / ROUTE_LIMITS.sample_m) : 0);
      return check;
    };
    const options = { blocked, edge, bounds: site.provider.bounds };
    let path = yield* searchSiteRoute(state.pos, reachable, { ...options, grid: 16, maxNodes: 4500 });
    if (!path && direct > 1024) {
      // Some terrain is divided by a long ice rim. Look farther to each side
      // on a wider grid before spending the fine search on the nearer ground.
      path = yield* searchSiteRoute(state.pos, reachable, { ...options, grid: 32, maxNodes: 6500, margin: 2048 });
    }
    if (!path) path = yield* searchSiteRoute(state.pos, reachable, options);
    if (!path && direct > ROUTE_LIMITS.max_m) {
      // A narrow lane can meet the site grid a short drive away. Use the local
      // wheel search at either end, including when the grid can take a first
      // step but cannot turn. At the far end check the legs in arrival order.
      function* ports(point, rings, backwards = false) {
        const snapped = point.map((v) => Math.round(v / 8) * 8), paths = new Map();
        const local = { blocked: backwards ? (a, b) => blocked(b, a) : blocked,
          edge: backwards ? (a, b) => edge(b, a) : edge, grid_m: 2, maxExpansions: 448, maxSamples: 15000 };
        for (const ring of rings) for (let n = 0; n < 8; n++) {
          const angle = n * Math.PI / 4;
          const p = [snapped[0] + 8 * Math.round(ring * Math.cos(angle)), snapped[1] + 8 * Math.round(ring * Math.sin(angle))];
          yield;
          if (!clearTarget(p) || !stands(p)) continue;
          const { path } = yield* searchLocalRoute(point, p, local);
          if (path) paths.set(p, path);
          if (paths.size === 3) return paths;
        }
        return paths;
      }
      const snapped = state.pos.map((v) => Math.round(v / 8) * 8);
      let attached = false;
      for (const dz of [-8, 0, 8]) for (const dx of [-8, 0, 8]) {
        if (attached) break;
        const p = [snapped[0] + dx, snapped[1] + dz];
        attached = distance(p, state.pos) > EPS && !blocked(state.pos, p) && (yield* edge(state.pos, p)) > 0;
      }
      const starts = !attached || !stands(state.pos) || nearFixed(state.pos, 8)
        ? [...(yield* ports(state.pos, [6, 12])).values()] : [];
      const entrances = [[state.pos], ...starts];
      if (starts.length) {
        path = yield* searchSiteRoute(state.pos, reachable, { ...options, entrances, grid: 16, maxNodes: 4500 });
        if (!path) path = yield* searchSiteRoute(state.pos, reachable, { ...options, entrances });
      }
      if (!path && nearFixed(reachable[0], 16)) {
        const ends = yield* ports(reachable[0], [2, 6], true);
        if (ends.size) {
          const targets = [...ends.keys()];
          path = yield* searchSiteRoute(state.pos, targets, { ...options, entrances, grid: 16, maxNodes: 4500 });
          if (!path) path = yield* searchSiteRoute(state.pos, targets, { ...options, entrances });
          if (path) path.push(...ends.get(path.at(-1)).slice(0, -1).reverse());
        }
      }
    }
    if (path) {
      const route = [];
      let from = path[0];
      for (let i = 1; i < path.length;) {
        let next = i;
        while (next + 1 < path.length && distance(from, path[next + 1]) <= DRIVE_LEG_M) next++;
        for (; next > i; next--) {
          if (!blocked(from, path[next]) && (yield* test.edgeSteps(from, path[next])) > 0) break;
          yield;
        }
        from = path[next];
        route.push(from);
        i = next + 1;
        yield;
      }
      return yield* takeRoute(route);
    }
    if (direct > ROUTE_LIMITS.max_m) return { stop: 'no_path' };
  }
  const localTarget = waypoint(site, owner, state.pos, goals?.find(clearTarget) ?? target, direct, lessor);
  // Ask the coarse map before paying for a search.
  if (stands(state.pos) && !nearFixed(state.pos)) {
    yield* site.reach.warm(state.pos, ROUTE_LIMITS.max_m);
    if (!site.reach.connected(owner, state.pos, localTarget, ROUTE_LIMITS.max_m, visit?.plot, lessor)) return { stop: 'no_path' };
  }
  const prefix = thing.design_id + ':' + Number(thing.deployed) + ':' + test.loadKg;
  const pad = Math.max(radius, Math.hypot(Math.max(...model.axles.map(Math.abs)), model.track_m / 2)) + CELL_M;
  const localEdge = function* (a, b) {
    const length = distance(a, b);
    if (length <= EPS || length > CACHED_EDGE_M || !(pad <= CACHED_EDGE_M) || !site.meter) return yield* test.edgeSteps(a, b);
    const work = site.meter.work;
    const value = yield* site.reach.localEdge(prefix, a, b, pad, site.ground, () => test.edgeSteps(a, b));
    site.meter.work = work + 16 * Math.ceil(length / ROUTE_LIMITS.sample_m);
    return value;
  };
  let { path, expansions, samples } = yield* searchLocalRoute(state.pos, localTarget, {
    blocked, edge: localEdge, ...(localWork && LOCAL_ROUTE_BUDGET),
  });
  // A coarse search stuck near its start can miss the turn off a narrow
  // ramp. Retry at the same 1 m spacing as the loaded retreat check.
  if (!path && expansions <= 8 && samples < LOCAL_ROUTE_BUDGET.maxSamples) {
    ({ path } = yield* searchLocalRoute(state.pos, localTarget, {
      blocked, edge: localEdge, grid_m: 1, maxExpansions: LOCAL_ROUTE_BUDGET.maxExpansions - expansions,
      maxSamples: LOCAL_ROUTE_BUDGET.maxSamples - samples,
    }));
  }
  if (!path) {
    // Another owner's work area in the way will be released; wait for it.
    const box = bounds(state.pos, localTarget, radius + 6);
    const conflicts = site.edits.find(box, thing.id).filter((id) => site.things.get(id)?.owner.id !== owner);
    if (conflicts.length) return { wait: 'reserved', box: site.things.get(conflicts.sort()[0])?.lease };
    return { stop: 'no_path' };
  }
  const waypoints = path.slice(1);
  const first = waypoints.shift();
  const span = distance(state.pos, first);
  const end = span > DRIVE_LEG_M ? pointToward(state.pos, first, DRIVE_LEG_M / span) : first;
  if (end !== first) waypoints.unshift(first);
  const leg = yield* test.legSteps(state, end, t);
  if (!leg) return { stop: 'no_path' };
  thing.work = { ...thing.work, travel: travel + distance(state.pos, leg.end.pos), route: waypoints };
  return { current: leg };
}

/** Energy to lift this soil out of a hopper, at least what the scoop motor draws meanwhile. */
export function unloadCost(model, soil) {
  const seconds = volumeOf(soil) * UNLOAD_S_PER_M3;
  const lift = massOf(soil) * MARS.g * LIFT_M / 3600;
  return { seconds, energy: Math.max(lift, Math.max(100, model.scoop_W) * seconds / 3600) + model.aux_W * seconds / 3600 };
}

// A cut's approach can be driven forwards even when the same wheels cannot
// leave it in reverse. Check the loaded return before sending the machine in,
// then check it again on the ground the cut would leave.
function* quarryDig(site, thing, model, step, t) {
  const result = yield* dig(site, thing, model, step, t);
  const leg = result.current;
  if (!leg || thing.work?.phase === 'leave') return result;
  const { pos } = leg.end, reach = Math.min(6, model.scoop_reach_m), side = entrySide(step, site.ground);
  const axis = side < 2 ? 0 : 1, cross = 1 - axis, inward = side % 2 ? -1 : 1;
  const rect = leg.bite?.rect ?? [...step.from.map((v, i) => Math.round(Math.min(v, step.to[i]) / CELL_M) * CELL_M),
    ...step.from.map((v, i) => Math.round(Math.max(v, step.to[i]) / CELL_M) * CELL_M)];
  const near = rect[axis + (inward < 0 ? 2 : 0)], far = rect[axis + (inward > 0 ? 2 : 0)];
  const along = (pos[axis] - near) * inward + reach;
  if (near === far || along <= 0.05 || along > Math.abs(far - near) + 0.5 ||
      pos[cross] < rect[cross] - 0.5 || pos[cross] > rect[cross + 2] + 0.5) return result;
  const mouth = pos.slice();
  mouth[axis] = near - inward * reach;
  const owner = thing.owner.id, lessor = site.lessor?.(thing.id);
  const radius = radiusOf(thing, model);
  const mayEnter = (p) => site.land.mayEnter(owner, ...p, radius, undefined, lessor);
  if (!mayEnter(mouth)) return { stop: 'no_exit' };
  const ground = result.edit ? site.ground.fork() : site.ground;
  if (result.edit) ground.merge(result.edit);
  const reverse = legs({ ...site, ground }, thing, model, model.hopper_kg);
  const blocked = (a, b) => !mayEnter(b) || blockedRoute(site, thing, radius, a, b, true, undefined, lessor);
  // A narrow turn at the bottom of the ramp can fall between 2 m grid points.
  const { path } = yield* searchLocalRoute(pos, mouth, {
    edge: reverse.edgeSteps, blocked, minGrid_m: 1, maxExpansions: 64, maxSamples: 2000,
  });
  if (!path) return { stop: 'no_exit' };
  return { ...result, retreats: path.slice(1).map((end, i) => bounds(path[i], end, radius)) };
}

// Tip outboard without driving onto a wall. A small load stays clear of the
// lane the blade is making ahead of the machine.
function* rampSpoil(site, thing, model, ux, uz, t) {
  const { state } = thing, ground = site.ground, reach = radiusOf(thing, model) + 1.3;
  const share = Math.min(1, 0.6 / volumeOf(state.soil)), soil = state.soil.map((v) => v * share);
  const sides = [-2, 2, -3, 3, 4].map((eighths) => {
    const angle = eighths * Math.PI / 4, a = reach * Math.cos(angle), b = reach * Math.sin(angle);
    return [state.pos[0] + a * ux - b * uz, state.pos[1] + a * uz + b * ux];
  });
  sides.sort((a, b) => ground.heightAt(...a) - ground.virginHeightAt(...a) - ground.heightAt(...b) + ground.virginHeightAt(...b));
  for (const [x, z] of sides) {
    yield;
    const bite = ground.spread({ kind: 'dump', rule: 2, x, z, soil, spread_m: 5 });
    const box = biteBounds(bite);
    if (!site.land.mayWork(thing.owner.id, box)) continue;
    const edit = site.prepare(bite);
    if (!(edit.volume_m3 > EPS)) continue;
    const { energy, seconds } = unloadCost(model, edit.soil);
    if (state.battery_Wh < energy) return { stop: 'no_charge' };
    const duration = minDuration(seconds);
    if (site.protect(thing, box, t, bounds([x, z], [x, z], 1.5), t + duration)) continue;
    const held = site.reserve(thing, edit.reads, t + duration);
    if (held) return held === 'plan_boundary' ? { wait: held } : { wait: 'reserved', box: held.box, until: held.until };
    return { current: segment('dump', t, duration, state, {
      ...state, battery_Wh: state.battery_Wh - energy, soil: state.soil.map((v, i) => Math.max(0, v - edit.soil[i])),
    }, { bite }), edit };
  }
  return { stop: 'dump_full' };
}

function* escapeRamp(site, thing, model, target, t) {
  if (!model.cutter || !model.drive_W || !model.wheels.length || !model.hopper_m3 || !(model.scoop_reach_m > 0)) {
    return { stop: 'blocked' };
  }
  const { state } = thing, owner = thing.owner.id, ground = site.ground;
  const left = distance(state.pos, target);
  if (left <= 0.05) return { advance: true };
  const ux = (target[0] - state.pos[0]) / left, uz = (target[1] - state.pos[1]) / left;
  if (!thing.work?.plane) {
    if (left > PROGRAM_LIMITS.dig_span_m) return { stop: 'no_exit' };
    const at = stance(ground, model, ...state.pos, ux, uz, {}).height;
    const grade = (ground.heightAt(...target) - at) / left;
    if (Math.abs(grade) > 0.8 * slopeLimit(model, model.hopper_kg, 'graded')) return { stop: 'no_exit' };
    thing.work = { plane: [...state.pos, at, grade * ux, grade * uz] };
  }
  const radius = radiusOf(thing, model), lessor = site.lessor?.(thing.id);
  const reach = Math.min(6, model.scoop_reach_m), limit = Math.min(left, reach / 2);
  const test = legs(site, thing, model);
  for (let d = limit; d >= Math.min(left, CELL_M); d -= CELL_M) {
    const end = pointToward(state.pos, target, d / left);
    if (!mayStand(site, thing, model, end) || blockedRoute(site, thing, radius, state.pos, end, true, undefined, lessor)) continue;
    const leg = test.leg(state, end, t);
    if (leg) return { current: leg };
  }
  const room = hopperSpace(model, publicState(state));
  const a = pointToward(state.pos, target, Math.min(left, Math.max(CELL_M, model.axles[1])) / left);
  const b = pointToward(state.pos, target, Math.min(left + model.axles[1], reach + CELL_M) / left);
  const r = Math.min(model.cutter.width_m / 2, MAX_BITE_RADIUS_M);
  // A scoop can be narrower than the wheel track. Sweep both shoulders before
  // declaring the finished centre of the ramp undriveable.
  const shoulder = Math.max(0, model.track_m / 2 + CELL_M - r), offsets = shoulder > 0 ? [0, -shoulder, shoulder] : [0];
  let rights = false;
  for (const offset of offsets) {
    yield;
    const from = [a[0] - offset * uz, a[1] + offset * ux], to = [b[0] - offset * uz, b[1] + offset * ux];
    const soil = stripSoil(ground, from, to);
    const perf = soil && digPerformance(model, publicState(state).load_kg, model.cutter.max_depth_m, 2 * r, 0, soil, 1);
    const bite = ground.spread({ kind: 'grade', rule: 2, x: from[0], z: from[1], x2: to[0], z2: to[1], radius: r,
      depth: perf?.depth ?? 0, plane: thing.work.plane, tol: 0.02, carry: state.soil, room });
    const box = biteBounds(bite);
    if (!site.land.mayWork(owner, box)) continue;
    rights = true;
    const edit = site.prepare(bite);
    if (!(edit.cut_m3 + edit.fill_m3 > EPS)) continue;
    const cost = unloadCost(model, [edit.fill_m3, 0]);
    const cutTime = edit.cut_m3 ? edit.cut_m3 / perf.m3PerSecond : 0;
    const energy = edit.cut_m3 * (perf?.Wh_per_m3 ?? 0) + cost.energy;
    if (state.battery_Wh < energy) return { stop: 'no_charge' };
    const duration = minDuration(cutTime + cost.seconds);
    const standing = site.protect(thing, box, t, bounds(from, to, r), t + duration);
    if (standing === 'passing' || standing === 'yield') return { wait: 'reserved', box, until: t + 2000 };
    if (standing) continue;
    const held = site.reserve(thing, edit.reads, t + duration);
    if (held) return held === 'plan_boundary' ? { wait: held } : { wait: 'reserved', box: held.box, until: held.until };
    return { current: segment('grade', t, duration, state, { ...state, heading: headingTo(state.pos, target),
      battery_Wh: state.battery_Wh - energy, soil: state.soil.map((v, i) => Math.max(0, v + edit.soil[i])) }, { bite }), edit };
  }
  if (!rights) return { stop: 'no_rights' };
  return room <= EPS ? yield* rampSpoil(site, thing, model, ux, uz, t) : { stop: 'no_exit' };
}

// Try other positions in range when the nearest side of a placement faces
// a wall, a closed parcel, or the placement next to it.
function approachPoints(preferred, { center, gap }) {
  const a = Math.atan2(preferred[1] - center[1], preferred[0] - center[0]);
  return [preferred, ...[1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 7, -7, 8].map((n) => {
    const angle = a + n * Math.PI / 8;
    return [center[0] + gap * Math.cos(angle), center[1] + gap * Math.sin(angle)];
  })];
}

// Both sides stand still through the unload. An owned machine receives in a
// `load` step. A foreign bin needs an order for the entire hopper.
function* transfer(site, thing, model, step, t, visit) {
  const { state } = thing;
  if (volumeOf(state.soil) <= EPS) return { advance: true };
  const work = thing.work ??= { since: t };
  // Wait for the receiver in one piece. It wakes this machine when it starts to load.
  const deadline = work.since + Math.ceil(step.seconds * 1000);
  const waiting = (until = deadline) => t >= deadline
    ? { stop: 'no_receiver' } : { wait: 'receiver', until: Math.min(until, deadline), peer: step.to };
  const other = site.things.get(step.to);
  if (!other || other.id === thing.id || !other.deployed || other.designHold || other.booksHold) return { stop: 'no_receiver' };
  const foreign = other.owner.id !== thing.owner.id, order = step.order ?? work.delivery_order_id;
  const quote = foreign && deliveryQuote(site, thing, other, t, state.soil, order);
  if (foreign && !quote || !foreign && order !== undefined) return { stop: 'no_receiver' };
  if (quote) work.delivery_order_id = quote.tag.id;
  const spec = site.model(other.design_id);
  if (!(spec.hopper_m3 > 0)) return { stop: 'no_receiver' };
  const plan = other.resume ? [] : other.plan ?? [], active = plan[planIndex(plan, t)];
  const receiving = other.kind === 'placement'
    ? !active : active?.kind === 'load' && active.t0 <= t && !active.take;
  if (!receiving) return waiting();
  // A feed bin has room for what it has used up since it was last filled.
  const at = other.kind === 'placement' ? site.binState(other, t) : active.start;
  const clearance = radiusOf(thing, model) + radiusOf(other, spec), span = distance(state.pos, at.pos);
  if (span > clearance + PROGRAM_LIMITS.transfer_range_m) {
    // Mobile receivers rendezvous at their chosen loading point. A stationary
    // bin is a destination in its own right, even when both pieces are ours.
    if (other.kind !== 'placement') return waiting();
    const port = approach(state.pos, at.pos, clearance + PROGRAM_LIMITS.transfer_range_m / 2, span);
    return yield* drive(site, thing, model, port, t, false, visit, { center: at.pos, gap: distance(at.pos, port) });
  }
  const load = volumeOf(state.soil), carried = publicState(at), room = hopperSpace(spec, carried);
  if (foreign && load - room > EPS) return { stop: 'no_receiver' };
  const rate = !foreign && site.feeds?.get(other.id);
  if (rate) {
    const density = soilDensity('regolith');
    const batch = Math.min(load, MIN_FEED_M3, spec.hopper_m3, spec.hopper_kg / density);
    if (room + EPS < batch) {
      // The plant takes the bin's mix in proportion. Wait for both volume
      // and weight capacity, up to the transfer's existing deadline.
      const missing = Math.max(carried.load_m3 + batch - spec.hopper_m3,
        carried.load_m3 * (carried.load_kg + batch * density - spec.hopper_kg) / carried.load_kg);
      return waiting(t + Math.ceil(missing / rate));
    }
  }
  if (room <= EPS) return waiting();
  const share = foreign ? 1 : Math.min(1, room / load);
  const soil = state.soil.map((v) => v * share);
  if (!(volumeOf(soil) > EPS)) return waiting();
  const { seconds, energy } = unloadCost(model, soil);
  if (state.battery_Wh < energy) return { stop: 'no_charge' };
  const duration = minDuration(seconds);
  // Soil moves at the end of unloading. Start only if it can land by expiry.
  if (foreign && t + duration > quote.expires) return { stop: 'no_receiver' };
  // The receiver must still be there when the soil lands.
  if (other.kind === 'machine' && active.t1 < t + duration) return waiting();
  return {
    current: segment('transfer', t, duration, state, {
      ...state, battery_Wh: state.battery_Wh - energy,
    }, { give: { to: other.id, soil } }),
    deliver: { to: other.id, soil, time: t + duration, seen: other, ...(quote && { tag: { ...quote.tag } }) },
    advanceOnFinish: share >= 1 || other.kind === 'placement', boundary: true,
  };
}

// Stand still to be loaded. Ends when the hopper is full or the time is up.
function load(thing, model, step, t) {
  const work = thing.work ??= { since: t };
  const deadline = work.since + step.seconds * 1000;
  if (hopperSpace(model, publicState(thing.state)) <= EPS || t >= deadline) return { advance: true };
  return { current: segment('load', t, deadline - t, thing.state), boundary: true };
}

export function* planAction(site, thing, model, step, t, visit) {
  if (step.kind === 'charge' || step.kind === 'discharge') {
    const approachDrive = (site, item, spec, target, at) => {
      const source = site.things.get(step.source ?? step.to), center = source.state.pos;
      return drive(site, item, spec, target, at, false, visit, { center, gap: distance(center, target) });
    };
    return yield* charge(site, thing, model, step, t, approachDrive, segment, approach);
  }
  if (step.kind === 'wait') return {
    current: segment('wait', t, minDuration(Math.max(1, step.seconds)), thing.state), advanceOnFinish: true,
  };
  if (!thing.deployed) return { stop: 'blocked' };
  switch (step.kind) {
    case 'go_to': return yield* drive(site, thing, model, step.pos, t);
    case 'dig': return step.escape ? yield* escapeRamp(site, thing, model, step.escape, t) : yield* quarryDig(site, thing, model, step, t);
    case 'dump': return yield* dump(site, thing, model, step, t);
    case 'stockpile': {
      const work = thing.work;
      const result = yield* stockpile(site, thing, model, step, t);
      // A stockpile approach uses the short work route but ends at a
      // stationary tipping point. Keep it outside a bite already reserved.
      const end = result.current;
      const pending = end?.kind === 'drive' && site.pendingAt?.(thing, end.end.pos, footingRadius(thing, model));
      if (!pending) return result;
      thing.work = work;
      return { wait: 'reserved', box: pending.box, until: pending.until };
    }
    case 'grade': return yield* grade(site, thing, model, step, t);
    case 'sinter': return yield* sinter(site, thing, model, step, t);
    case 'transfer': return yield* transfer(site, thing, model, step, t, visit);
    case 'load': return load(thing, model, step, t);
    default: throw new Error('invalid stored action');
  }
}
