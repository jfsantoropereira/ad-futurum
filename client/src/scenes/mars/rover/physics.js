import * as THREE from 'three';
import { MARS } from '../../../../../shared/constants.js';
import { computePart, partCenterOffset, partHalfExtents } from '../../../../../shared/design.js';
import {
  clamp, driveForce, electricalWork, MAX_DRIVE_SPEED, ROLLING_RESISTANCE, skidCommand, soilCuttingForce, soilDensity,
  steerCurvature, steerLayout, wheelSteerAngle,
} from './model.js';
import { createAssist } from './assist.js';

const UP = new THREE.Vector3(0, 1, 0);
const AXLE = new THREE.Vector3(0, 0, 1);
const NOSE = new THREE.Vector3(1, 0, 0);
const CYLINDER_TO_AXLE = new THREE.Quaternion().setFromAxisAngle(NOSE, Math.PI / 2);
const IDENTITY = new THREE.Quaternion();
const GRID = 129;
export const STEP = 1 / 60;

let RAPIER;
let initialization;
export function initPhysics() {
  return initialization ??= import('@dimforge/rapier3d-compat').then(async ({ default: engine }) => {
    await engine.init();
    RAPIER = engine;
  });
}

export function prepareParts(parts, stats) {
  return parts.map((part, i) => {
    const [x, y, z] = part.rot.map(THREE.MathUtils.degToRad);
    const rotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z));
    const position = new THREE.Vector3(...part.pos);
    const half = new THREE.Vector3(...partHalfExtents(part));
    const center = new THREE.Vector3(...partCenterOffset(part)).applyQuaternion(rotation).add(position);
    return { part, rotation, position, half, center, mass: stats.parts[i].mass_kg };
  });
}

function bodyCollider({ part, center, half, rotation }, wheel) {
  const d = RAPIER.ColliderDesc;
  let collider;
  switch (part.type) {
    case 'sphere':
      collider = d.ball(half.x);
      break;
    case 'wheel':
      collider = d.cylinder(part.width / 2, part.radius);
      rotation = rotation.clone().multiply(CYLINDER_TO_AXLE);
      center = center.clone().addScaledVector(UP, wheel.travel);
      break;
    case 'battery':
      if (!part.radius) break;
      // Cylindrical batteries use the same shape as the other cylinders.
      collider = d.cylinder(half.y, half.x);
      break;
    case 'cylinder':
      collider = d.cylinder(half.y, half.x);
      break;
    case 'capsule': case 'tank':
      collider = d.capsule(Math.max(0, half.y - half.x), half.x);
      break;
    case 'wedge': {
      const { x, y, z } = half;
      collider = d.convexHull(new Float32Array([-x, -y, -z, x, -y, -z, x, y, -z,
        -x, -y, z, x, -y, z, x, y, z]));
      break;
    }
  }
  collider = (collider ?? d.cuboid(half.x, half.y, half.z))
    .setTranslation(center.x, center.y, center.z).setRotation(rotation).setDensity(0).setFriction(0.65);
  // A wheel on its bump stop still turns. Its shell is a shape that cannot, so
  // it is left without friction of its own on the ground: grip, braking and
  // side force all come from the tyre model in measureContact(). (With friction
  // a bottomed front axle is a locked skid, and the machine trips over it.)
  // A boulder still stops it: stones ask for the larger friction of the pair.
  if (part.type === 'wheel') collider.setFriction(0).setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min);
  return collider;
}

function addInertia(result, mass, half, rotation, offset, com) {
  const r = new THREE.Matrix4().makeRotationFromQuaternion(rotation).elements;
  const h = half.toArray().map((v) => v * v);
  const d = offset.clone().sub(com).toArray().map((v) => v * v);
  const sumH = h[0] + h[1] + h[2];
  const sumD = d[0] + d[1] + d[2];
  for (let axis = 0; axis < 3; axis++) {
    let moment = sumD - d[axis];
    for (let k = 0; k < 3; k++) moment += r[4 * k + axis] ** 2 * (sumH - h[k]) / 3;
    result.setComponent(axis, result.getComponent(axis) + mass * moment);
  }
}

function updateMass(body, designParts, designMass, designCom, hoppers) {
  let mass = designMass;
  const com = designCom.clone().multiplyScalar(designMass);
  const loads = [];
  for (const hopper of hoppers) {
    if (!hopper.kg) continue;
    const { spec, capacity, volume, kg } = hopper;
    const height = 2 * spec.half.y * volume / capacity;
    const center = new THREE.Vector3(0, -spec.half.y + height / 2, 0)
      .applyQuaternion(spec.rotation).add(spec.position);
    const half = spec.half.clone();
    half.y = height / 2;
    com.addScaledVector(center, kg);
    mass += kg;
    loads.push({ mass: kg, half, rotation: spec.rotation, position: center });
  }
  com.divideScalar(mass);
  const inertia = new THREE.Vector3();
  for (const { mass, half, rotation, position } of [...designParts, ...loads]) {
    addInertia(inertia, mass, half, rotation, position, com);
  }
  inertia.max(new THREE.Vector3().setScalar(Math.max(1e-15, mass * 1e-8)));
  body.setAdditionalMassProperties(mass, com, inertia, IDENTITY, true);
  body.recomputeMassPropertiesFromColliders();
}

export function makeGround(world, terrain, cell = terrain.cell ?? 0.25) {
  const half = cell * (GRID - 1) / 2;
  const samples = new Float32Array(GRID * GRID);
  const heights = new Float32Array(GRID * GRID);
  let x = 0;
  let z = 0;
  let collider;
  let dirty = false;
  const release = terrain.onChange((minX, minZ, maxX, maxZ) => {
    if (minX <= x + half && maxX >= x - half && minZ <= z + half && maxZ >= z - half) dirty = true;
  });
  return {
    update(position, force = false) {
      const recenter = !collider || Math.max(Math.abs(position.x - x), Math.abs(position.z - z)) > half * 0.35;
      if (!recenter && !(force && dirty)) return collider;
      if (recenter) {
        x = cell * Math.round(position.x / cell);
        z = cell * Math.round(position.z / cell);
      }
      const grid = terrain.sampleGrid(x, z, GRID, cell, samples);
      // Rapier uses X for columns and Z for rows, with each column contiguous.
      for (let ix = 0; ix < GRID; ix++) {
        for (let iz = 0; iz < GRID; iz++) heights[ix * GRID + iz] = grid[iz * GRID + ix];
      }
      if (collider) world.removeCollider(collider, true);
      collider = world.createCollider(RAPIER.ColliderDesc.heightfield(GRID - 1, GRID - 1, heights,
        { x: half * 2, y: 1, z: half * 2 }, RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES)
        .setTranslation(x, 0, z).setFriction(0.8));
      dirty = false;
      return collider;
    },
    dispose() { if (typeof release === 'function') release(); },
  };
}

/**
 * Stones near the vehicle, from terrain.rocksNear, refreshed as it moves; the
 * nearest `max` of each sort when there are more.
 *   - smaller than minRadius: left out, a wheel rolls over a pebble;
 *   - standing no higher than rideHeight: a bump. Wheels ride over it on their
 *     suspension (ride()), nothing else touches it;
 *   - taller: a static ball that stops the vehicle. It grips, so a wheel that
 *     runs into one stops against it instead of being thrown up its flank.
 */
export function makeStones(world, terrain, { reach = 10, minRadius = 0.2, rideHeight = 0, max = 40 } = {}) {
  const held = new Map();
  let bumps = [];
  let x = Infinity, z = Infinity, dirty = true;
  if (typeof terrain.rocksNear !== 'function') return { colliders: held, update() {}, ride: (o, d, limit) => limit, dispose() {} };
  // Digging and piling bury or carry off the stones that lay there.
  const release = terrain.onChange?.((minX, minZ, maxX, maxZ) => {
    if (minX <= x + reach && maxX >= x - reach && minZ <= z + reach && maxZ >= z - reach) dirty = true;
  });
  const nearest = (list) => {
    if (list.length <= max) return list;
    const gap = (rock) => Math.hypot(rock.x - x, rock.z - z) - rock.radius;
    return list.sort((a, b) => gap(a) - gap(b)).slice(0, max);
  };
  return {
    colliders: held,
    get bumps() { return bumps; },
    update(position) {
      if (!dirty && Math.max(Math.abs(position.x - x), Math.abs(position.z - z)) < reach * 0.25) return;
      x = position.x; z = position.z; dirty = false;
      const low = [], tall = [];
      for (const rock of terrain.rocksNear(x, z, reach)) {
        if (rock.radius < minRadius) continue;
        const top = rock.y + rock.radius - terrain.heightAt(rock.x, rock.z);
        if (top > rideHeight) tall.push(rock); else if (top > 0.03) low.push(rock);
      }
      bumps = nearest(low);
      const keep = new Set();
      for (const rock of nearest(tall)) {
        const key = `${Math.round(rock.x * 100)},${Math.round(rock.z * 100)},${Math.round(rock.radius * 100)}`;
        keep.add(key);
        if (!held.has(key)) held.set(key, world.createCollider(RAPIER.ColliderDesc.ball(rock.radius)
          .setTranslation(rock.x, rock.y, rock.z).setFriction(1.2).setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)));
      }
      for (const [key, collider] of held) {
        if (keep.has(key)) continue;
        world.removeCollider(collider, true);
        held.delete(key);
      }
    },
    /**
     * How far a wheel's ray travels before it meets a bump, at most `limit`.
     * Each bump is taken a little wider than it is (same top), so the wheel
     * starts to climb before its middle is over the stone, as a round wheel does.
     */
    ride(origin, direction, limit, widen = 0) {
      let best = limit;
      for (const rock of bumps) {
        const radius = rock.radius + widen;
        const cx = rock.x - origin.x, cy = rock.y - widen - origin.y, cz = rock.z - origin.z;
        const along = cx * direction.x + cy * direction.y + cz * direction.z;
        if (along <= 0) continue;
        const off = cx * cx + cy * cy + cz * cz - along * along;
        if (off >= radius * radius) continue;
        const t = Math.max(0, along - Math.sqrt(radius * radius - off));
        if (t < best) best = t;
      }
      return best;
    },
    dispose() { if (typeof release === 'function') release(); },
  };
}

export function makeEquipment(specs, stats) {
  const wheels = [], scoops = [], hoppers = [];
  const sharedDepth = stats.perf.dig?.usable_depth_m ?? 0;
  for (const spec of specs) {
    const p = spec.part;
    if (p.type === 'wheel') {
      wheels.push({ spec, travel: p.radius * 0.36, offset: 0, spin: 0, omega: 0, steer: 0 });
    } else if (p.type === 'scoop') {
      const lip = new THREE.Vector3(p.depth * 1.35, -p.depth * 0.75, 0)
        .applyQuaternion(spec.rotation).add(spec.position);
      scoops.push({ spec, lip, depth: Math.min(sharedDepth, p.depth * 0.7), slide: 0, anchor: null });
    } else if (p.type === 'hopper') {
      hoppers.push({ spec, capacity: computePart(p).capacity_m3, kg: 0, volume: 0 });
    }
  }
  // Each spring is sized for the weight its own corner carries at rest, as a
  // builder would fit them: the machine then sits level whatever its balance.
  // (Equal springs under an off-centre load leave it nose down before it has
  // moved, and a tall one goes on over.) Shares of the weight per wheel, from
  // the design's centre of mass; no wheel is given less than a third of an even share.
  if (wheels.length) {
    const n = wheels.length, mean = (f) => wheels.reduce((sum, w) => sum + f(w.spec.position), 0) / n;
    const mx = mean((p) => p.x), mz = mean((p) => p.z);
    let sxx = 0, szz = 0, sxz = 0;
    for (const { spec } of wheels) { const dx = spec.position.x - mx, dz = spec.position.z - mz; sxx += dx * dx; szz += dz * dz; sxz += dx * dz; }
    const com = stats.com || [mx, 0, mz], cx = com[0] - mx, cz = com[2] - mz, det = sxx * szz - sxz * sxz;
    const a = det > 1e-9 ? (cx * szz - cz * sxz) / det : sxx > 1e-9 ? cx / sxx : 0;
    const b = det > 1e-9 ? (cz * sxx - cx * sxz) / det : szz > 1e-9 ? cz / szz : 0;
    let total = 0;
    for (const wheel of wheels) {
      wheel.share = Math.max(1 / (3 * n), 1 / n + a * (wheel.spec.position.x - mx) + b * (wheel.spec.position.z - mz));
      total += wheel.share;
    }
    for (const wheel of wheels) wheel.share /= total;
  }
  return { wheels, scoops, hoppers };
}

/**
 * assist: stability control between the driver and the motors (assist.js). On
 * unless told otherwise; `false` passes throttle and steering straight through,
 * an object is taken as its tuning. setAssist(on) switches it while driving.
 */
export function createSimulation({ specs, stats, terrain, equipment, pose, flight, obstacles = [], assist = true }) {
  const { wheels, scoops, hoppers } = equipment;
  const designCom = new THREE.Vector3(...stats.com);
  const halfSpan = Math.max(Math.abs(stats.bbox.min[0]), Math.abs(stats.bbox.max[0]),
    Math.abs(stats.bbox.min[2]), Math.abs(stats.bbox.max[2]));
  const lattice = terrain.cell ?? 0.25;
  // Keep the contact triangles on the terrain lattice. Oversize designs need
  // a wider patch so the ground still reaches both ends after recentering.
  const cell = Math.max(1, Math.ceil(halfSpan / (21 * lattice))) * lattice;
  const world = new RAPIER.World({ x: 0, y: -MARS.g, z: 0 });
  const ground = makeGround(world, terrain, cell);
  // Wheels climb a stone up to most of their own radius; a machine without
  // wheels (skids, a hull) is stopped by anything bigger than a pebble.
  const wheelRadius = wheels.length ? Math.min(...wheels.map(({ spec }) => spec.part.radius)) : 0;
  const stoneRule = { minRadius: wheels.length ? clamp(0.3 * wheelRadius, 0.08, 0.3) : 0.2, rideHeight: 0.8 * wheelRadius };
  const stones = makeStones(world, terrain, { reach: halfSpan + 8, ...stoneRule });
  // Where it turns about: the same geometry the wheels steer by and the stability control plans with.
  const layout = steerLayout(wheels.map(({ spec }) => ({ x: spec.position.x, z: spec.position.z, steer: !!spec.part.steer })));
  const control = wheels.length ? createAssist({ stats, wheels, terrain, layout, ...stoneRule, tune: typeof assist === 'object' ? assist : {} }) : null;
  let assistOn = assist !== false;
  const solids = [];
  let disposed = false;
  let body;
  try {
    world.timestep = STEP;
    world.lengthUnit = clamp(Math.max(...stats.bbox.size) / 3, 0.005, 1);
    ground.update(pose.position);
    stones.update(pose.position);
    for (const { center, half, rotation } of obstacles) {
      // A landing pad or a slab is ground to drive on, not a wall a hand high.
      if (half.y < 0.25) continue;
      solids.push(world.createCollider(RAPIER.ColliderDesc.cuboid(
        Math.max(0.01, half.x), Math.max(0.01, half.y), Math.max(0.01, half.z),
      ).setTranslation(center.x, center.y, center.z).setRotation(rotation).setFriction(0.8)));
    }
    body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(pose.position.x, pose.position.y, pose.position.z).setRotation(pose.rotation)
      .setLinvel(pose.linear.x, pose.linear.y, pose.linear.z).setAngvel(pose.angular)
      .setAngularDamping(0.45).setCcdEnabled(true).setCanSleep(!wheels.length));
    const wheelSpecs = new Map(wheels.map((wheel) => [wheel.spec, wheel]));
    const scoopSpecs = new Map(scoops.map((scoop) => [scoop.spec, scoop]));
    for (const spec of specs) {
      const shape = bodyCollider(spec, wheelSpecs.get(spec));
      if (flight) shape.setRestitution(0.16).setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max);
      const collider = world.createCollider(shape, body);
      const scoop = scoopSpecs.get(spec);
      if (scoop) scoop.collider = collider;
    }
    updateMass(body, specs, stats.mass_kg, designCom, hoppers);
  } catch (error) {
    ground.dispose();
    stones.dispose();
    world.free();
    throw error;
  }

  const localDirection = new THREE.Vector3();
  const axle = new THREE.Vector3();
  const normal = new THREE.Vector3();
  const forward = new THREE.Vector3();
  const position = new THREE.Vector3();
  const rotation = new THREE.Quaternion();
  const up = new THREE.Vector3();
  const down = new THREE.Vector3();
  const origin = new THREE.Vector3();
  const friction = new THREE.Vector3();
  const right = new THREE.Vector3(), linear = new THREE.Vector3(), spin = new THREE.Vector3();
  const sensed = { position, forward, up, right, linvel: linear, angvel: spin, loaded: 1, grip: 0.6 };
  const ray = new RAPIER.Ray(origin, down);
  let castGround = ground.update(pose.position);
  const steerable = layout.steerable;
  const trackCenter = layout.center;
  let curvature = 0;
  const contacts = wheels.map(() => ({
    point: new THREE.Vector3(), forward: new THREE.Vector3(), lateral: new THREE.Vector3(), velocity: new THREE.Vector3(),
  }));
  // `refused`: the ground had no room for it here; it waits for the next place.
  const berm = { x: 0, z: 0, volume: 0, refused: false };
  let mass = body.mass();
  let loadChanged = false;
  let touching = false;

  function checkManifold(manifold) {
    for (let i = 0; i < manifold.numContacts() && !touching; i++) {
      touching = manifold.contactDist(i) <= 0.003;
    }
  }

  function checkCollider(collider) {
    if (!touching) world.contactPair(castGround, collider, checkManifold);
  }

  /** Standing on a boulder or a roof counts as standing, the same as on the ground. */
  function checkSolid(solid) {
    if (!touching) world.contactPairsWith(solid, (other) => { if (!touching) world.contactPair(solid, other, checkManifold); });
  }

  // Soil is never destroyed: what the ground refuses stays in the berm.
  function flushBerm() {
    if (!(berm.volume > 0)) return;
    berm.volume = Math.min(berm.volume, Math.max(0, Number(terrain.dump(berm.x, berm.z, berm.volume)) || 0));
    if (berm.volume <= 1e-9) berm.volume = 0;
    berm.refused = berm.volume > 0;
  }

  function applyLoad() {
    if (!loadChanged) return;
    updateMass(body, specs, stats.mass_kg, designCom, hoppers);
    mass = stats.mass_kg + hoppers.reduce((sum, hopper) => sum + hopper.kg, 0);
    loadChanged = false;
  }

  function syncTransform() {
    position.copy(body.translation());
    rotation.copy(body.rotation());
    up.copy(UP).applyQuaternion(rotation);
    down.copy(up).negate();
    forward.copy(NOSE).applyQuaternion(rotation);
  }

  function measureContact(wheel, contact) {
    const { spec, travel } = wheel;
    const { part } = spec;
    // Each steered wheel aims at the one turn centre: the inner wheel more, a rear one the other way.
    const steerAngle = part.steer ? wheelSteerAngle(curvature, spec.position.x, spec.position.z, layout) : 0;
    wheel.steer += clamp((steerAngle - wheel.steer) * (1 - Math.exp(-14 * STEP)), -3 * STEP, 3 * STEP);
    origin.copy(spec.position).addScaledVector(UP, travel).applyQuaternion(rotation).add(position);
    const rest = part.radius + 1.63 * travel;
    const upright = up.y > 0.12;
    let hit = upright ? castGround.castRayAndGetNormal(ray, rest, false) : null;
    let distance = hit?.timeOfImpact ?? rest;
    // A stone under the wheel is more ground: the same push, from higher up.
    const bump = upright ? stones.ride(origin, down, distance, 0.5 * part.radius) : distance;
    const onStone = bump < distance;
    if (onStone) distance = bump;
    wheel.offset = clamp(part.radius + travel - distance, -0.63 * travel, travel);
    contact.load = 0;
    contact.drive = 0;
    if (hit && hit.normal.y <= 0.05) hit = null;
    if (!hit && !onStone) return;
    if (hit) normal.copy(hit.normal); else normal.copy(UP);
    contact.point.copy(origin).addScaledVector(down, distance);
    body.velocityAtPoint(contact.point, contact.velocity);
    axle.copy(AXLE).applyQuaternion(spec.rotation).applyAxisAngle(UP, wheel.steer).applyQuaternion(rotation);
    contact.forward.crossVectors(normal, axle).normalize();
    if (contact.forward.lengthSq() < 0.5) return;
    contact.lateral.crossVectors(contact.forward, normal);
    const sprungMass = mass * (wheel.share ?? 1 / wheels.length);
    const spring = sprungMass * MARS.g / (0.63 * travel);
    // Softer in bump than in rebound, as a road damper is: the wheel rides up over a
    // stone without throwing the body, and the body settles after it in one swing,
    // not a long bounce in the low gravity.
    const closing = contact.velocity.dot(normal) < 0;
    const damper = (closing ? 0.5 : 0.85) * 2 * Math.sqrt(sprungMass * spring);
    const effectiveDamper = Math.min(damper, sprungMass / STEP);
    // Past its ride height the spring stiffens toward the bump stop (three times
    // the rate by the end of the travel), as a real one does: a machine that
    // dives under braking or leans in a turn is caught before it runs out of travel.
    const squeeze = Math.max(0, rest - distance - 0.63 * travel);
    contact.load = clamp(spring * (rest - distance + squeeze * squeeze / travel) - effectiveDamper * contact.velocity.dot(normal),
      0, sprungMass * MARS.g * 5);
    contact.weight = contact.load / Math.max(0.25, normal.y);
    contact.speed = contact.velocity.dot(contact.forward);
    contact.slip = contact.velocity.dot(contact.lateral);
    // A fixed axle ahead of or behind the turn's axle (a six-wheeler's middle and rear
    // pair) is carried round the turn sideways. Its bogie and tyres give to that, so
    // most of that sideways speed is not counted as a skid the tyre resists: otherwise
    // the fixed axles hold the machine straight and it ploughs on.
    if (steerable && !part.steer) {
      const along = spec.position.x - layout.pivot;
      contact.slip -= 0.85 * along * axle.crossVectors(spin, forward).dot(contact.lateral);
    }
    const material = terrain.materialAt(contact.point.x, contact.point.z);
    contact.grip = (material === 'ice' ? 0.28 : material === 'rock' ? 0.72 : 0.6) * contact.load;
    body.addForceAtPoint(friction.copy(normal).multiplyScalar(contact.load), contact.point, true);
    wheel.omega = -contact.speed / part.radius;
  }

  function measureScoop(scoop, lowered) {
    const { spec, lip } = scoop;
    const { part } = spec;
    const point = scoop.point ??= new THREE.Vector3();
    const direction = scoop.direction ??= new THREE.Vector3();
    point.copy(lip).applyQuaternion(rotation).add(position);
    direction.copy(NOSE).applyQuaternion(spec.rotation).applyQuaternion(rotation);
    direction.y = 0;
    direction.normalize();
    const radius = part.width / 2;
    let slide = 0;
    if (lowered && up.y > 0.35 && direction.dot(forward) > 0.45 && wheels.length) {
      const height = terrain.heightAt(point.x + direction.x * radius * 0.65, point.z + direction.z * radius * 0.65);
      slide = clamp((height - point.y - scoop.depth) / up.y, -part.depth * 4, 0);
    }
    // Retract slowly on release, but let the lowered blade follow the ground within its stroke.
    scoop.slide = lowered ? slide : THREE.MathUtils.lerp(scoop.slide, 0, 0.24);
    const deployed = lowered || Math.abs(scoop.slide) > 0.001;
    if (scoop.collider.isEnabled() === deployed) scoop.collider.setEnabled(!deployed);
    point.addScaledVector(up, scoop.slide);
    const x = point.x + direction.x * radius * 0.65;
    const z = point.z + direction.z * radius * 0.65;
    scoop.cut = lowered && up.y > 0.35 && direction.dot(forward) > 0.45 && wheels.length
      ? clamp(terrain.heightAt(x, z) - point.y, 0, scoop.depth) : 0;
    scoop.material = terrain.materialAt(x, z);
    return scoop.cut > 0.00001;
  }

  function collect(result, radius) {
    let remaining = Math.max(0, result.volume_m3 || 0);
    const density = soilDensity(result.material);
    for (const hopper of hoppers) {
      const accepted = Math.min(remaining, Math.max(0, hopper.capacity - hopper.volume));
      hopper.volume += accepted;
      hopper.kg += accepted * density;
      remaining -= accepted;
      loadChanged ||= accepted > 0;
      if (remaining <= 0) return;
    }
    localDirection.copy(AXLE).applyQuaternion(rotation);
    const behind = Math.max(0.25, -stats.bbox.min[0]) + radius;
    const side = Math.max(0.25, stats.bbox.max[2], radius) + radius;
    const bx = position.x - forward.x * behind + localDirection.x * side;
    const bz = position.z - forward.z * behind + localDirection.z * side;
    if (berm.volume && Math.hypot(berm.x - bx, berm.z - bz) > Math.max(0.4, radius)) {
      flushBerm();
      berm.refused = false;
    }
    berm.x = bx;
    berm.z = bz;
    berm.volume += remaining;
    if (berm.volume > 0.04) flushBerm();
  }

  function cutGround(scoop) {
    const { point, direction, spec, cut } = scoop;
    const radius = spec.part.width / 2;
    const spacing = radius * 0.5;
    if (!scoop.anchor) {
      scoop.anchor = { x: point.x, z: point.z };
      return;
    }
    const anchor = scoop.anchor;
    const dx = point.x - anchor.x;
    const dz = point.z - anchor.z;
    const distance = Math.hypot(dx, dz);
    if (distance < spacing || dx * direction.x + dz * direction.z <= 0) return;
    // Overlapping discs sweep the blade width. Limit each pass so overlap leaves a shallow trench.
    const count = Math.min(8, Math.floor(distance / spacing));
    const stride = distance / spacing > 8 ? distance / count : spacing;
    for (let i = 0; i < count; i++) {
      anchor.x += dx * stride / distance;
      anchor.z += dz * stride / distance;
      if (terrain.materialAt(anchor.x, anchor.z) === 'rock') continue;
      const result = terrain.dig(anchor.x, anchor.z, radius, cut * spacing / (1.5 * radius));
      collect(result, radius);
    }
  }

  return {
    step({ throttle, steer, lift = 0, dig, budgetW, rebuildGround }) {
      syncTransform();
      castGround = ground.update(position, rebuildGround);
      stones.update(position);
      body.resetForces(false);
      body.resetTorques(false);
      spin.copy(body.angvel());
      const flightW = flight?.apply(body, mass, { throttle, steer, lift, budgetW }, STEP) ?? 0;
      budgetW -= flightW;
      if (flight?.engaged) {
        throttle = 0;
        steer = 0;
      } else if (control && assistOn) {
        // What its own instruments give it: attitude, rates, and the wheel loads of the step before.
        right.copy(AXLE).applyQuaternion(rotation);
        linear.copy(body.linvel()); spin.copy(body.angvel());
        let load = 0, grip = 0;
        for (const contact of contacts) { load += contact.load || 0; grip += contact.grip || 0; }
        sensed.loaded = load / (mass * MARS.g); sensed.grip = load > 0 ? grip / load : 0; sensed.mass = mass;
        ({ throttle, steer } = control.apply(throttle, steer, sensed));
      }
      const speed = friction.copy(body.linvel()).dot(forward);
      // The turn asked for. Driven by hand, a full lock is eased off as speed rises so a
      // flick of the stick at speed does not roll it; the stability control does its own.
      curvature = steerable ? steerCurvature(steer, layout.lever) / (control && assistOn ? 1 : 1 + (speed / 7) ** 2) : 0;
      // A machine on tracks (no steered wheel) turns by driving one side harder than the
      // other, and its computer works the two sides to the yaw rate the stick asks for,
      // braking the inner side when it has to, as a skid-steer rover's does. The rate is
      // bounded by the sideways acceleration the ground will give.
      let trackSteer = steer;
      if (!steerable && wheels.length && !flight?.engaged) {
        if (throttle === 0 && steer === 0) {
          trackSteer = 0;
        } else {
          const yawRate = spin.dot(up), want = -steer * Math.min(1.3, 2 / Math.max(0.6, Math.abs(speed)));
          trackSteer = clamp(0.6 * steer - 3.5 * (want - yawRate), -1, 1);
        }
      }
      const cutting = [];
      let scoopPower = 0;
      for (const scoop of scoops) {
        if (measureScoop(scoop, dig) && (speed > 0.02 || throttle > 0)) {
          cutting.push(scoop);
          scoopPower += scoop.spec.part.motor_w || 0;
        } else scoop.anchor = null;
      }
      if (budgetW <= 0 || scoopPower > budgetW) {
        for (const scoop of cutting) scoop.anchor = null;
        cutting.length = 0;
        scoopPower = 0;
      }

      let requestedW = 0;
      for (let i = 0; i < wheels.length; i++) {
        const wheel = wheels[i];
        measureContact(wheel, contacts[i]);
        const side = Math.sign(wheel.spec.position.z - trackCenter);
        const command = steerable ? throttle : skidCommand(throttle, trackSteer, side);
        contacts[i].command = budgetW > 0 ? command : 0;
        if (contacts[i].load > 0) requestedW += Math.abs(command) * (wheel.spec.part.motor_w || 0);
        else {
          // Off the ground a driven wheel spins up under its motor and a free one runs down.
          const target = budgetW > 0 && wheel.spec.part.motor_w ? -command * 6 / wheel.spec.part.radius : 0;
          wheel.omega += (target - wheel.omega) * (1 - Math.exp(-(target ? 3 : 0.8) * STEP));
        }
        wheel.spin = (wheel.spin + wheel.omega * STEP) % (2 * Math.PI);
      }
      const powerScale = requestedW > 0 ? clamp((budgetW - scoopPower) / requestedW, 0, 1) : 0;
      let netForward = 0;
      for (let i = 0; i < wheels.length; i++) {
        const contact = contacts[i];
        if (contact.load <= 0) continue;
        const wheel = wheels[i];
        const { part } = wheel.spec;
        const { command, speed, slip, grip } = contact;
        const launch = clamp(part.radius * 2, 0.1, 0.6);
        const speedLimit = clamp((MAX_DRIVE_SPEED - Math.sign(command) * speed) / 0.4, 0, 1);
        const powerSpeed = Math.max(Math.abs(speed), speed * Math.sign(command) + MARS.g * STEP);
        const drive = driveForce(command, (part.motor_w || 0) * powerScale * speedLimit, powerSpeed, launch);
        const rolling = -ROLLING_RESISTANCE * contact.load * clamp(speed / 0.28, -1, 1);
        // Held still: the parking brake, against the slope too. (A track stopped to turn
        // about is not parked.) Asked the other way while rolling: the service brake,
        // which takes no electricity, as hard as asked, alongside the motor.
        const parking = command === 0 && part.motor_w && (steerable || steer === 0);
        const against = command * speed < 0 && Math.abs(speed) > 0.05;
        const brake = parking ? -grip * 0.48 * clamp(speed / 0.18, -1, 1) + contact.weight * contact.forward.y
          : against ? -grip * 0.7 * Math.abs(command) * clamp(speed / 0.25, -1, 1) : 0;
        const lateral = contact.weight * contact.lateral.y
          - slip * mass / wheels.length * (steerable ? 12 : 6 - 4.5 * Math.abs(steer));
        const longitudinal = drive + brake;
        const limit = Math.min(1, grip / Math.max(1e-12, Math.hypot(longitudinal, lateral)));
        const actual = longitudinal * limit + rolling;
        contact.drive = drive * limit;
        netForward += actual * contact.forward.dot(forward);
        friction.copy(contact.forward).multiplyScalar(actual).addScaledVector(contact.lateral, lateral * limit);
        body.addForceAtPoint(friction, contact.point, true);
      }

      // A stationary blade can hold back the motors, with no forward work until the rover advances.
      let resistance = Math.max(0, netForward + mass * (Math.max(0, speed) * 0.75 / STEP - MARS.g * forward.y));
      for (const scoop of cutting) {
        const force = Math.min(resistance, soilCuttingForce(scoop.spec.part.width, scoop.cut, scoop.material));
        resistance -= force;
        body.addForceAtPoint(friction.copy(scoop.direction).multiplyScalar(-force), scoop.point, true);
      }

      const descent = flight?.engaged ? body.linvel().y : 0;
      world.step();
      if (flight?.engaged) {
        touching = false;
        world.contactPairsWith(castGround, checkCollider);
        if (!touching) touching = contacts.some(({ load }) => load > mass * MARS.g * 0.04);
        if (!touching) { for (const solid of stones.colliders.values()) checkSolid(solid); solids.forEach(checkSolid); }
        flight.afterStep(body, { touching, lift, descent });
      }
      let used = 0;
      for (const contact of contacts) {
        if (contact.drive === 0) continue;
        body.velocityAtPoint(contact.point, friction);
        const speedAfter = friction.dot(contact.forward);
        used += electricalWork(contact.drive, (contact.speed + speedAfter) * STEP / 2);
      }
      const along = friction.copy(body.linvel()).dot(forward);
      if (along > 0.025) {
        syncTransform();
        for (const scoop of cutting) {
          scoop.point.copy(scoop.lip).applyQuaternion(rotation).add(position).addScaledVector(up, scoop.slide);
          cutGround(scoop);
        }
        used += scoopPower * STEP;
      } else for (const scoop of cutting) scoop.anchor = null;
      if (!cutting.length && berm.volume && !berm.refused) flushBerm();
      applyLoad();
      return Math.min(budgetW * STEP, used) + flightW * STEP;
    },
    dump() {
      flushBerm();
      const volume = hoppers.reduce((sum, hopper) => sum + hopper.volume, 0);
      if (volume <= 0) return 0;
      syncTransform();
      const distance = Math.max(0.4, -stats.bbox.min[0]) + Math.max(0.7, Math.cbrt(volume) * 1.6);
      // What the ground refuses (a full heap, hard ground) stays in the hoppers, and on the LOAD figure.
      const refused = Math.min(volume, Math.max(0, Number(terrain.dump(position.x - forward.x * distance, position.z - forward.z * distance, volume)) || 0));
      const kept = refused > 1e-9 ? refused / volume : 0;
      for (const hopper of hoppers) {
        hopper.volume *= kept;
        hopper.kg *= kept;
      }
      loadChanged = true;
      applyLoad();
      return refused;
    },
    /** How far over it lies: 1 on its wheels, 0 on its side, -1 on its roof. */
    get upright() { return up.copy(UP).applyQuaternion(body.rotation()).y; },
    /**
     * What it costs to set it back on its wheels from where it lies, in joules:
     * the work of lifting its centre of mass over the edge it has to pivot on,
     * by a mechanism that turns half its electricity into lift.
     */
    rightingCost() {
      syncTransform();
      const half = Math.max(Math.abs(stats.bbox.min[2]), Math.abs(stats.bbox.max[2]));
      const reach = Math.hypot(half, Math.max(designCom.y - stats.bbox.min[1], stats.bbox.max[1] - designCom.y));
      origin.copy(designCom).applyQuaternion(rotation).add(position);
      const lift = Math.max(0.15 * reach, reach - (origin.y - terrain.heightAt(origin.x, origin.z)));
      return mass * MARS.g * lift / 0.5;
    },
    /**
     * Sets it back on its wheels, facing the way it lay, on the nearest ground
     * to where it is that has room for it: not on a boulder, not inside a
     * building. Wedged against one, that is a step or two away from it.
     */
    right() {
      syncTransform();
      // The way the nose points along the ground; lying nose up or down, the way its belly faces.
      let hx = forward.x, hz = forward.z;
      if (Math.hypot(hx, hz) < 0.35) { hx = -up.x * Math.sign(forward.y || 1); hz = -up.z * Math.sign(forward.y || 1); }
      if (Math.hypot(hx, hz) < 1e-3) hx = 1;
      const turn = new THREE.Quaternion().setFromAxisAngle(UP, Math.atan2(-hz, hx));
      const room = halfSpan + 0.15, foot = new THREE.Vector3(), unturn = new THREE.Quaternion();
      const clear = (x, z) => {
        for (const rock of terrain.rocksNear?.(x, z, room) || []) {
          if (rock.radius >= stoneRule.minRadius && rock.y + rock.radius - terrain.heightAt(rock.x, rock.z) > stoneRule.rideHeight) return false;
        }
        for (const { center, half, rotation: tilt } of obstacles) {
          if (half.y < 0.25) continue;
          foot.set(x - center.x, 0, z - center.z).applyQuaternion(unturn.copy(tilt).invert());
          if (Math.abs(foot.x) < half.x + room && Math.abs(foot.z) < half.z + room) return false;
        }
        return true;
      };
      let x = position.x, z = position.z;
      search: for (let ring = 0; ring <= 10; ring++) {
        for (let k = 0; k < (ring ? 8 : 1); k++) {
          const a = k * Math.PI / 4 + ring * 0.5, px = position.x + Math.cos(a) * ring * room * 0.6, pz = position.z + Math.sin(a) * ring * room * 0.6;
          if (clear(px, pz)) { x = px; z = pz; break search; }
        }
      }
      // Level, on the highest ground under its footprint: the springs take up the rest.
      let top = terrain.heightAt(x, z);
      for (const fx of [stats.bbox.min[0], 0, stats.bbox.max[0]]) for (const fz of [stats.bbox.min[2], 0, stats.bbox.max[2]]) {
        foot.set(fx, 0, fz).applyQuaternion(turn);
        top = Math.max(top, terrain.heightAt(x + foot.x, z + foot.z));
      }
      body.setTranslation({ x, y: top - stats.bbox.min[1] + 0.03, z }, true);
      body.setRotation(turn, true);
      body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      syncTransform();
      castGround = ground.update(position, true);
      stones.update(position);
    },
    /** Lays it on its roof where it stands (to try the RIGHT action without driving off something). */
    upset() {
      syncTransform();
      const over = new THREE.Quaternion().setFromAxisAngle(NOSE, Math.PI).premultiply(rotation);
      body.setTranslation({ x: position.x, y: position.y + stats.bbox.max[1] - stats.bbox.min[1] + 0.2, z: position.z }, true);
      body.setRotation(over, true);
      body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    },
    /** What the stability control last decided, for the HUD and for tuning: { limit, reason, roll } or null. */
    get assist() { return control && assistOn ? control.info : null; },
    /** Whether the stability control is between the driver and the motors; setAssist turns it on or off. */
    get assistOn() { return !!control && assistOn; },
    setAssist(on) { assistOn = !!on; },
    sync(pose) {
      pose.position.copy(body.translation());
      pose.rotation.copy(body.rotation());
      pose.linear.copy(body.linvel());
      pose.angular.copy(body.angvel());
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      flushBerm();
      ground.dispose();
      stones.dispose();
      world.free();
      for (const scoop of scoops) {
        scoop.collider = null;
        scoop.anchor = null;
      }
    },
  };
}
