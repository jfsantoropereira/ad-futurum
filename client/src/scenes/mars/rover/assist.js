// Stability control: what a rover's computer does between the driver's hand
// and the motors. The rigid body, its mass and Mars gravity are left alone;
// this only decides how much of the asked throttle and steering to pass on.
//
//   const assist = createAssist({ stats, wheels, terrain, minRadius, rideHeight });
//   const out = assist.apply(throttle, steer, state);     // -> { throttle, steer }
//   state = { position, forward, up, right, linvel, angvel, loaded, grip, mass }
//   loaded: share of the weight on the wheels (0 in the air), grip: friction of the ground under them
//
// Four things, all from quantities a real machine measures (attitude and rates
// from its inertial unit, wheel loads, a height map of the ground ahead):
//   1. lateral acceleration is held below what tips or slides the machine:
//      the steering angle is cut back as speed rises, and a hard turn asked
//      for at speed first slows it;
//   2. the ground ahead is read from the height data, along both wheel tracks,
//      as far as the machine needs to brake: crests, ledges and holes (a change
//      of slope the suspension cannot follow at this speed), side slopes, steep
//      descents and stones in the way each set a speed, and it is down to that
//      speed when it gets there;
//   3. when the roll angle or roll rate climbs anyway, it lets go of the
//      throttle and steers into the roll;
//   4. in the air it does nothing, and lands with the wheels straight.
// It slows the machine; it does not stop it. Held at a cliff edge the driver
// still goes over, at walking pace.
//
// Tuned to stay out of the way of ordinary driving: it uses most of what the
// machine can take before it tips or slides, lets the suspension work over
// rough ground, and keeps its stops for real edges and slopes. Asked the
// other way while moving it brakes as hard as is safe, then backs up.
import { MARS } from '../../../../../shared/constants.js';
import { MOTOR } from '../../../../../shared/materials.js';
import { MAX_STEER, ROLLING_RESISTANCE, steerLayout } from './model.js';

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const CRAWL = 0.9;                // m/s: the slowest it is ever told to go
const NEAR_STEP = 0.5;            // m between samples on the lattice
const NEAR_REACH = 12;            // m read at full detail
const STONE_REACH = 26;           // m ahead it looks for stones
const FAR_REACH = 70;             // m read at 4 m detail, as far as braking needs

export const ASSIST_DEFAULTS = {
  lateral: 0.7,                   // share of the tipping or sliding limit used for cornering
  turnShare: 0.85,                // a turn is slowed for until this share of the asked curvature can be had
  kink: 1.5,                      // share of the vertical speed the suspension droop can follow
  dip: 3,                         // the same for a rise (compression), which is kinder than a drop
  brake: 1.4,                     // m/s^2 it counts on when planning to slow
  stop: 2.2,                      // m/s^2 at most when the driver asks the other way while moving
  coast: 0.8,                     // m/s^2 at most when the driver lets go
  cruise: 12,                     // m/s: never asked to go faster, however smooth the ground
  tiltFrom: 0.45, tiltTo: 0.8,    // slope as a share of what tips it: full speed below, a crawl above
  bump: 1.6,                      // stones ridden over: how hard a knock is taken
  drop: 2,                        // a fall of this many wheel radii, steeper than 45 degrees, is not driven into
  tiltStop: 0.8,                  // nor a slope this near the angle it goes over at
  hold: 0.9,                      // nor one steeper than this share of what its grip holds
  margin: 0.7,                    // m it stops short of such a thing
  axle: 0.75,                     // share of the acceleration that would lift an axle it will use
};

export function createAssist({ stats, wheels, terrain, layout, minRadius = 0.2, rideHeight = 0, tune = {} }) {
  if (!wheels.length) return null;
  const P = { ...ASSIST_DEFAULTS, ...tune };
  const g = MARS.g;
  const xs = wheels.map((w) => w.spec.position.x), zs = wheels.map((w) => w.spec.position.z);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), z0 = Math.min(...zs), z1 = Math.max(...zs);
  const base = Math.max(0.4, x1 - x0), track = Math.max(0.3, z1 - z0);
  const radius = Math.min(...wheels.map((w) => w.spec.part.radius)), travel = Math.min(...wheels.map((w) => w.travel));
  const steerable = wheels.some((w) => w.spec.part.steer);
  // The lever the steering works on (physics.js steers by the same layout).
  const lever = (layout ?? steerLayout(wheels.map((w) => ({ x: w.spec.position.x, z: w.spec.position.z, steer: !!w.spec.part.steer })))).lever;
  // Centre of mass over the plane the wheels stand on, and inside their rectangle.
  const floor = Math.min(...wheels.map((w) => w.spec.position.y - w.spec.part.radius));
  const comH = Math.max(0.05, stats.com[1] - floor);
  const side = Math.max(0.05, track / 2 - Math.abs(stats.com[2] - (z0 + z1) / 2));
  // The angles it goes over at. A machine on springs leans further than the
  // ground does: by the ratio of the moment its height gives to the stiffness of
  // its suspension about that axis, counting the wheels that carry real weight
  // (one that is nearly unloaded at rest hangs free as soon as it leans).
  let stiffRoll = 0, stiffPitch = 0;
  for (const w of wheels) {
    if (w.share !== undefined && w.share < 0.5 / wheels.length) continue;
    const k = (w.share ?? 1 / wheels.length) / (0.63 * w.travel);          // spring rate over weight, 1/m
    stiffRoll += k * (w.spec.position.z - stats.com[2]) ** 2; stiffPitch += k * (w.spec.position.x - stats.com[0]) ** 2;
  }
  const firm = (stiff) => clamp(1 - comH / Math.max(stiff, 1e-6), 0.25, 1);
  const ssf = side / comH * firm(stiffRoll), tip = Math.atan(ssf);
  const pitchFwd = Math.atan(Math.max(0.05, x1 - stats.com[0]) / comH * firm(stiffPitch));
  const pitchBack = Math.atan(Math.max(0.05, stats.com[0] - x0) / comH * firm(stiffPitch));
  const halfWidth = Math.max(track / 2 + 0.6 * radius, Math.abs(stats.bbox.min[2]), Math.abs(stats.bbox.max[2]));
  const noseF = Math.max(x1 + radius, stats.bbox.max[0]), noseB = Math.max(-x0 + radius, -stats.bbox.min[0]);
  // Vertical speed a wheel can be given and still follow the ground: what its droop travel allows under this gravity.
  const follow = Math.sqrt(2 * g * 0.63 * travel);
  const motorW = wheels.reduce((sum, w) => sum + (w.spec.part.motor_w || 0), 0);
  const launch = clamp(radius * 2, 0.1, 0.6);          // as in physics.js: full force below this speed
  // The deceleration it plans with: no more than it can use without going over its nose.
  P.brake = clamp(0.8 * P.axle * g * Math.tan(pitchFwd), 0.35, P.brake);

  const nearN = Math.round(NEAR_REACH / NEAR_STEP) + 1;
  const hl = new Float32Array(nearN), hr = new Float32Array(nearN);
  const farStep = Math.max(2, base), farN = Math.ceil(FAR_REACH / farStep) + 1;
  const fl = new Float32Array(farN), fr = new Float32Array(farN);
  const info = { limit: Infinity, reason: '', target: 0, roll: 0, steer: 0 };
  let tick = 0, nearLimit = Infinity, farLimit = Infinity, nearWhy = '', farWhy = '', stoneLimit = Infinity, lastDir = 1;
  let scanX = 0, scanZ = 0, scanDX = 1, scanDZ = 0;
  let hold = 0.6, stopAt = Infinity, stopWhy = '', nearStop = Infinity, farStop = Infinity, nearStopWhy = '', farStopWhy = '';
  // Stopped at a hazard: 0 no, 1 held there, 2 the driver has let go, 3 asked again: let it through.
  let held = 0, passUntil = 0, passX = 0, passZ = 0, clock = 0, heldFor = 0, stall = 0;

  /** The speed allowed now, for a limit of `v` met `d` metres ahead. */
  let brake = P.brake;
  const from = (v, d) => Math.sqrt(v * v + 2 * brake * Math.max(0, d));
  const ramp = (x, a, b, hi) => (x <= a ? Infinity : x >= b ? CRAWL : CRAWL + (hi - CRAWL) * (1 - (x - a) / (b - a)) ** 2);

  /**
   * Reads two wheel tracks ahead and returns the speed allowed now.
   * h(x, z) gives the ground; n samples `step` apart starting `start` metres
   * ahead, along the arc it is turning on (bend: rad per metre, + to the left).
   * sharp: the ground is sampled finely enough for an edge to be an edge.
   * Leaves in `stopAt` how far off the nearest thing is that it should not drive
   * into at any speed (a drop taller than a wheel, a side slope or a descent
   * past what it can stand on), or Infinity.
   */
  function profile(h, L, R, n, step, start, px, pz, dx, dz, bend, pitchOver, pitchUp, sharp) {
    let cx = px + dx * start, cz = pz + dz * start;
    const cb = Math.cos(bend * step), sb = Math.sin(bend * step);
    for (let k = 0; k < n; k++) {
      const sx = -dz * track / 2, sz = dx * track / 2;        // to the right of the way it is going
      L[k] = h(cx - sx, cz - sz); R[k] = h(cx + sx, cz + sz);
      cx += dx * step; cz += dz * step;
      const nx = dx * cb + dz * sb; dz = -dx * sb + dz * cb; dx = nx;
    }
    let best = Infinity, why = '';
    stopAt = Infinity;
    const take = (v, d, name) => { const a = from(Math.max(CRAWL, v), d); if (a < best) { best = a; why = name; } };
    const stop = (d, name) => { if (d < stopAt) { stopAt = d; stopWhy = name; } };
    const fall = P.drop * radius, span = Math.max(1, Math.round(2 / step));
    let pl = 0, pr = 0, steep = 0, climb = 0;
    for (let k = 0; k + 1 < n; k++) {
      const d = k * step;
      const sl = (L[k + 1] - L[k]) / step, sr = (R[k + 1] - R[k]) / step;
      if (k > 0) {
        for (const kink of [sl - pl, sr - pr]) {
          // A wheel meeting a change of slope is given the vertical speed v * kink. Past
          // what its travel can follow it leaves the ground (a crest, a ledge) or is
          // thrown up (a rise). Read coarsely, the same change is a curve, not an edge.
          const a = Math.abs(kink);
          if (a < 0.02) continue;
          if (kink < 0) take(sharp ? P.kink * follow / a : Math.sqrt(0.7 * g * step / a), d, 'crest');
          else take(sharp ? P.dip * follow / a : Math.sqrt(1.8 * g * step / a), d, 'rise');
        }
      }
      pl = sl; pr = sr;
      // A drop: ground that falls away steeper than 45 degrees, by more than a wheel can step down.
      if (sl < -1 || sr < -1) {
        const e = Math.min(n - 1, k + span), T = sl < sr ? L : R;
        if (T[k] - T[e] > fall || (!sharp && T[k] - T[k + 1] > fall)) stop(d, 'drop');
      }
      // How near the ground there is to what it can stand on: its lean across the
      // way against the angle it tips at, its pitch along it against the angle it
      // goes over its nose (or tail) at, taken together.
      const pitch = Math.atan((sl + sr) / 2), lean = Math.atan((L[k] - R[k]) / track);
      // A climb is the kind direction: too steep, and it only fails to get up. It counts for less.
      const q = Math.hypot(lean / tip, pitch < 0 ? pitch / pitchOver : 0.6 * pitch / pitchUp);
      take(ramp(q, P.tiltFrom, P.tiltTo, P.cruise), d, Math.abs(lean) / tip > Math.abs(pitch) / pitchOver ? 'side slope' : pitch < 0 ? 'descent' : 'climb');
      // One steep sample is a bump; a length of it is a slope to stay off. So is ground
      // its wheels cannot hold it on, across or down: it would slide. Straight up, it
      // takes a longer stretch of that before it is not worth starting on.
      const slide = Math.hypot(Math.tan(lean), Math.min(0, Math.tan(pitch))) > P.hold * hold;
      steep = q > P.tiltStop || slide ? steep + step : 0;
      if (steep >= 1.5) stop(d - steep + step, 'slope');
      climb = Math.tan(pitch) > 1.2 * P.hold * hold ? climb + step : 0;
      if (climb >= 5) stop(d - climb + step, 'climb');
    }
    info.reason = why;
    return best;
  }

  /** Stones in the way: tall ones are walls, low ones a knock that grows with speed. */
  function stones(px, pz, dx, dz, start, reach) {
    let best = Infinity;
    const list = terrain.rocksNear?.(px + dx * (start + reach / 2), pz + dz * (start + reach / 2), reach / 2 + halfWidth) || [];
    for (const rock of list) {
      if (rock.radius < minRadius) continue;
      const rx = rock.x - px, rz = rock.z - pz, along = rx * dx + rz * dz - start, off = Math.abs(-rx * dz + rz * dx);
      if (along < -rock.radius || along > reach || off > halfWidth + rock.radius + 0.1) continue;
      const top = rock.y + rock.radius - terrain.heightAt(rock.x, rock.z);
      if (top <= 0.03) continue;
      const d = along - rock.radius - 0.3;
      // Over a low stone the wheel climbs `top` in the length sqrt(2 r top).
      const v = top > rideHeight ? CRAWL : P.bump * follow / Math.sqrt(top / (2 * radius));
      const a = from(Math.max(CRAWL, v), d);
      if (a < best) best = a;
    }
    return best;
  }

  const out = { throttle: 0, steer: 0 };
  return {
    info,
    /** Geometry the control works from; also what the report on the starter designs quotes. */
    geometry: { base, track, comHeight: comH, ssf, tipDeg: tip * 57.2958, pitchFwdDeg: pitchFwd * 57.2958, pitchBackDeg: pitchBack * 57.2958 },
    apply(throttle, steer, s) {
      tick++;
      const vf = s.linvel.x * s.forward.x + s.linvel.y * s.forward.y + s.linvel.z * s.forward.z;
      const speed = Math.hypot(s.linvel.x, s.linvel.z);
      // Which way it is going, or about to.
      const dir = Math.abs(vf) > 0.4 ? Math.sign(vf) : throttle !== 0 ? Math.sign(throttle) : lastDir;
      lastDir = dir;
      const rightDown = -s.right.y, rollRate = s.angvel.x * s.forward.x + s.angvel.y * s.forward.y + s.angvel.z * s.forward.z;
      info.roll = Math.asin(clamp(rightDown, -1, 1));
      out.throttle = throttle; out.steer = steer;
      if (s.up.y < 0.2) return out;                    // on its side or roof: nothing here can help
      // In the air: no drive, no brake to pitch it over as it lands, wheels straight.
      if (s.loaded < 0.05) { out.throttle = 0.02 * dir; out.steer = 0; info.reason = 'air'; return out; }

      // ---- the ground ahead
      let dx, dz;
      if (speed > 1.2) { dx = s.linvel.x / speed; dz = s.linvel.z / speed; }
      else { const f = Math.hypot(s.forward.x, s.forward.z) || 1; dx = dir * s.forward.x / f; dz = dir * s.forward.z / f; }
      const nose = dir > 0 ? noseF : noseB, pitchOver = dir > 0 ? pitchFwd : pitchBack, pitchUp = dir > 0 ? pitchBack : pitchFwd;
      // What it can count on to slow down with from here: less on the way down a
      // slope, and never more than keeps its tail on the ground.
      const slopeNow = clamp(dir * s.forward.y, -1, 1), levelNow = Math.sqrt(1 - slopeNow * slopeNow);
      brake = clamp(0.8 * P.axle * g * (Math.tan(pitchOver) * levelNow + slopeNow), 0.12, P.brake);
      // The arc it is on: yaw rate over speed, + to the left.
      const bend = speed > 1.2 ? clamp(s.angvel.y / speed, -0.35, 0.35) : 0;
      const stale = Math.hypot(s.position.x - scanX, s.position.z - scanZ) > 0.2 || dx * scanDX + dz * scanDZ < 0.995;
      if (tick % 3 === 1 || (stale && tick % 3 === 2)) {
        // From the axle it leads with, so the ground under the front wheels counts.
        const start = nose - radius - NEAR_STEP;
        nearLimit = profile(terrain.heightAt, hl, hr, nearN, NEAR_STEP, start, s.position.x, s.position.z, dx, dz, bend, pitchOver, pitchUp, true);
        // (The reading starts under the leading axle; what sticks out ahead of it must stop short too.)
        nearWhy = info.reason; nearStop = stopAt + start - nose; nearStopWhy = stopWhy;
        scanX = s.position.x; scanZ = s.position.z; scanDX = dx; scanDZ = dz;
      }
      if (tick % 12 === 2) {
        const reach = clamp(speed * speed / (2 * brake) + 3 * base, NEAR_REACH, FAR_REACH);
        const n = Math.min(farN, Math.ceil(reach / farStep) + 1);
        farLimit = profile(terrain.heightApprox || terrain.heightAt, fl, fr, n, farStep, nose, s.position.x, s.position.z, dx, dz, bend, pitchOver, pitchUp, false);
        farWhy = info.reason; farStop = stopAt; farStopWhy = stopWhy;
        stoneLimit = stones(s.position.x, s.position.z, dx, dz, nose, clamp(speed * speed / (2 * brake) + 2 * base, 4, STONE_REACH));
      }

      // ---- cornering
      const mu = s.grip > 0 ? s.grip : 0.6;
      hold = mu;
      const ay = P.lateral * g * Math.min(mu, ssf) * Math.max(0.2, Math.cos(info.roll) - Math.abs(Math.sin(info.roll)) / ssf);
      // On tracks a full stick asks for a turn about as tight as a car's at full lock.
      const curve = steerable ? Math.tan(MAX_STEER * Math.abs(steer)) / lever : 0.35 * Math.abs(steer);
      const turnLimit = curve > 1e-3 ? Math.max(1.6, Math.sqrt(ay / (P.turnShare * curve))) : Infinity;
      // ---- where it stands now
      const pitchNow = Math.asin(clamp(dir * s.forward.y, -1, 1));
      const here = ramp(Math.hypot(info.roll / tip, pitchNow < 0 ? pitchNow / pitchOver : 0.6 * pitchNow / pitchUp), P.tiltFrom, P.tiltTo, P.cruise);

      // Never faster than it can stop within what it has read.
      let limit = Math.min(P.cruise, Math.sqrt(2 * brake * (STONE_REACH - 4))), why = 'cruise';
      if (nearLimit < limit) { limit = nearLimit; why = nearWhy; }
      if (farLimit < limit) { limit = farLimit; why = 'far ' + farWhy; }
      if (stoneLimit < limit) { limit = stoneLimit; why = 'stone'; }
      if (turnLimit < limit) { limit = turnLimit; why = 'turn'; }
      if (here < limit) { limit = here; why = 'attitude'; }
      // ---- things it will not drive into unasked. The coarse reading only slows it for
      // them; the fine one, once it is in reach, says where to stop.
      clock += 1 / 60;
      const pressed = throttle * dir > 0.05, opposed = throttle * dir < -0.05;
      let halt = Infinity, haltWhy = '';
      if (nearStop < Infinity) { halt = nearStop - P.margin; haltWhy = nearStopWhy; }
      else if (farStop < Infinity && farStop > NEAR_REACH - 1) { halt = farStop - NEAR_REACH * 0.5; haltWhy = farStopWhy; }
      const passing = held === 3 && clock < passUntil && Math.hypot(s.position.x - passX, s.position.z - passZ) < 8;
      if (held === 3 && !passing) held = 0;
      if (halt < Infinity && !passing) {
        const v = Math.sqrt(2 * brake * Math.max(0, halt));
        if (v < limit) { limit = v; why = 'stop: ' + haltWhy; }
        // Held at it. Letting go and asking again is the driver's word that it is meant;
        // so is holding the throttle on against it for a moment and a half.
        if (halt < 0.6 && speed < 0.3) {
          heldFor = held === 1 && pressed ? heldFor + 1 / 60 : 0;
          if (held === 0 && pressed) held = 1;
          else if (held === 1 && !pressed) held = 2;
          else if ((held === 2 && pressed) || heldFor > 1.5) { held = 3; heldFor = 0; passUntil = clock + 10; passX = s.position.x; passZ = s.position.z; }
        }
      } else if (held === 1 || held === 2) { if (halt === Infinity) held = 0; }
      info.limit = limit; info.reason = why; info.held = held === 1 || held === 2;

      // ---- throttle. It works in accelerations and turns them into a motor command
      // through the drive law it knows (force = command x power / speed), braking with
      // the motors too. Neither way is it allowed the acceleration that would lift an
      // axle: a machine with its weight forward goes over its nose under a hard brake,
      // most of all on the way down a slope.
      const v = dir * vf;
      const slope = clamp(dir * s.forward.y, -1, 1), level = Math.sqrt(1 - slope * slope);       // sin and cos of the climb
      const brakeMax = Math.max(0, P.axle * g * (Math.tan(pitchOver) * level + slope));
      const driveMax = Math.max(0.3, P.axle * g * (Math.tan(pitchUp) * level - slope));
      let want;
      if (pressed) want = clamp(2.5 * (limit - v), -Math.min(brakeMax, 2 * P.brake), Math.min(driveMax, 4));
      // Asked the other way: brake as hard as asked and as is safe. Let go: come to rest gently.
      else want = v > 0.35 ? -Math.min(brakeMax, opposed ? P.stop * Math.abs(throttle) : P.coast) : 0;
      // What the wheels must push with for that, against rolling drag and the slope.
      const drag = (ROLLING_RESISTANCE * level + slope) * g;
      const force = (s.mass || stats.mass_kg) * (want + (v > 0.1 ? drag : Math.max(0, drag)));
      let cmd = force * Math.max(launch, Math.abs(vf)) / (motorW * MOTOR.efficiency);
      // What it works out is what level ground asks. Against a stone, a ledge or soft
      // ground it is not enough: held on the throttle and going nowhere, it gives more,
      // up to all the driver asks for.
      if (pressed && limit > 0.3 && v < Math.min(limit, 1.2) * 0.5) stall = Math.min(1, stall + 0.9 / 60);
      else stall = Math.max(0, stall - 1.5 / 60);
      if (pressed) {
        cmd = clamp(Math.max(cmd, stall), -1, Math.abs(throttle));
        // Stopped where it should stay: hand over to the parking brake.
        if (limit < 0.05 && v < 0.3) cmd = 0;
        else if (cmd === 0) cmd = 0.001;
        out.throttle = cmd * dir;
      } else if (v > 0.35 && motorW > 0) out.throttle = clamp(cmd, -1, 0.3) * dir || 0.001 * dir;
      // Slow enough: the asked reverse is passed on, and the next step's direction is the new one.
      else out.throttle = opposed ? throttle : 0;

      // ---- steering: no more than the lateral limit at this speed
      if (steerable) {
        const vv = Math.max(Math.abs(vf), 0.5);
        const lock = Math.max(0.05, Math.atan(lever * ay / (vv * vv)) / MAX_STEER);
        out.steer = clamp(steer, -lock, lock);
      } else out.steer = steer * clamp(25 / (vf * vf + 1e-6), 0.5, 1);

      // ---- going over: let go and steer into the roll
      // (Turning toward the low side throws the body back the other way, forward or in reverse.)
      const over = (rightDown + 0.35 * rollRate) / Math.sin(tip);
      if (Math.abs(over) > 0.45 && speed > 0.4) {
        const k = clamp((Math.abs(over) - 0.45) / 0.3, 0, 1);
        out.steer = clamp(out.steer + Math.sign(over) * k * (steerable ? 0.9 : 0.5), -1, 1);
        if (out.throttle * dir > 0.001) out.throttle = Math.max(0.001, Math.abs(out.throttle) * (1 - k)) * dir;
        info.reason = 'roll';
      }
      info.target = limit; info.steer = out.steer; info.throttle = out.throttle;
      return out;
    },
  };
}
