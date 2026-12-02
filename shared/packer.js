import { PALLET, STARSHIP } from './constants.js';
import { LIMITS, measureDesignHull } from './design.js';

const EPSILON = 1e-9;
const TOP_MERGE_LIMIT = 48;
// Each off-centre probe may traverse an entire 600-part design. Share the
// budget across all items in the load, including the height diagnostic.
const OFFSET_PART_BUDGET = 18000;

export const PALLET_LOAD = {
  bay_diameter_m: PALLET.diameter_m,
  bay_height_m: PALLET.load_height_m,
  payload_kg: PALLET.payload_kg,
  max_pieces: PALLET.max_pieces,
};

export const pieceCount = (items) => items.reduce((count, { qty }) => count + qty, 0);

function contains(outer, inner) {
  return outer.x0 <= inner.x0 + EPSILON && outer.x1 >= inner.x1 - EPSILON &&
    outer.z0 <= inner.z0 + EPSILON && outer.z1 >= inner.z1 - EPSILON;
}

function addSpace(spaces, space) {
  if (spaces.some((other) => contains(other, space))) return false;
  for (let i = spaces.length - 1; i >= 0; i--) {
    if (contains(space, spaces[i])) spaces.splice(i, 1);
  }
  spaces.push(space);
  return true;
}

function removeFootprint(spaces, box) {
  const remaining = [];
  const splits = [];
  for (const space of spaces) {
    const { x0, x1, z0, z1 } = space;
    if (x1 <= box.x0 + EPSILON || x0 >= box.x1 - EPSILON ||
        z1 <= box.z0 + EPSILON || z0 >= box.z1 - EPSILON) {
      remaining.push(space);
      continue;
    }
    // Keep both ways of spanning around the box so later cargo can use either.
    if (x0 + EPSILON < box.x0) splits.push({ x0, x1: box.x0, z0, z1 });
    if (x1 - EPSILON > box.x1) splits.push({ x0: box.x1, x1, z0, z1 });
    if (z0 + EPSILON < box.z0) splits.push({ x0, x1, z0, z1: box.z0 });
    if (z1 - EPSILON > box.z1) splits.push({ x0, x1, z0: box.z1, z1 });
  }
  for (const space of splits) addSpace(remaining, space);
  return remaining;
}

function addTop(spaces, box) {
  const pending = [box];
  for (let i = 0; i < pending.length && i < TOP_MERGE_LIMIT; i++) {
    const space = pending[i];
    if (!addSpace(spaces, space)) continue;
    // Keep individual tops available when this level is too fragmented
    // to explore more combinations of adjoining tops.
    if (spaces.length >= TOP_MERGE_LIMIT) break;
    for (const other of spaces) {
      if (other === space) continue;
      const x0 = Math.max(space.x0, other.x0), x1 = Math.min(space.x1, other.x1);
      const z0 = Math.max(space.z0, other.z0), z1 = Math.min(space.z1, other.z1);
      // Join coplanar tops across their shared span, keeping the full footprint supported.
      if (x0 <= x1 + EPSILON && z0 + EPSILON < z1) {
        const joined = { x0: Math.min(space.x0, other.x0), x1: Math.max(space.x1, other.x1), z0, z1 };
        if (!contains(space, joined) && !contains(other, joined)) pending.push(joined);
      }
      if (z0 <= z1 + EPSILON && x0 + EPSILON < x1) {
        const joined = { x0, x1, z0: Math.min(space.z0, other.z0), z1: Math.max(space.z1, other.z1) };
        if (!contains(space, joined) && !contains(other, joined)) pending.push(joined);
      }
    }
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(value, max));
}

function fitsCylinder(x, z, hx, hz, radiusSquared) {
  // The farthest corner bounds all four. Reject any overhang beyond the wall.
  return (Math.abs(x) + hx) ** 2 + (Math.abs(z) + hz) ** 2 <= radiusSquared;
}

function offsetHull(measure, center, axis, h, radius) {
  // An asymmetric load can straddle the bay axis with its box centre offset.
  // Probe possible axis positions and certify the entire shape at each one.
  const axes = [0, 1, 2].filter((i) => i !== axis);
  const [u, v] = axes;
  const margins = h.map((half) => radius - half);
  const steps = [-0.75, 0.75, -0.5, 0.5, -0.25, 0.25, -1, 1];
  function tryOffset(du, dv) {
    const offset = [0, 0, 0];
    offset[u] = du * margins[u];
    offset[v] = dv * margins[v];
    const reach = measure(center.map((n, i) => n + offset[i]), axis, radius + EPSILON);
    return reach <= radius + EPSILON ? { offset, reach } : null;
  }
  for (const step of steps) {
    const result = (margins[u] > EPSILON && tryOffset(step, 0)) ||
      (margins[v] > EPSILON && tryOffset(0, step));
    if (result) return result;
  }
  if (margins[u] > EPSILON && margins[v] > EPSILON) {
    for (const a of [-0.5, 0.5]) for (const b of [-0.5, 0.5]) {
      const result = tryOffset(a, b);
      if (result) return result;
    }
  }
  return null;
}

function needsOffset(h, vertical, horizontal, depth, hull, radius) {
  const hx = h[horizontal], hz = h[depth];
  return hx * hx + hz * hz > (radius + EPSILON) ** 2 &&
    !(hull?.['xyz'[vertical]] <= radius + EPSILON) && Math.max(hx, hz) <= radius + EPSILON;
}

const orientations = [['none', 1, 0, 2], ['z', 0, 1, 2], ['x', 2, 0, 1]];

// Bay and pallet packing use a fixed set of probe positions for a given design
// and radius. Persist the first hit and its cost so loading needs no part geometry.
export function cargoHullOffsets(design, { bbox, hull }) {
  const h = bbox.size.map((n) => n / 2);
  const center = bbox.min.map((min, i) => min + h[i]);
  const offsets = {};
  let measure;
  for (const radius of new Set([STARSHIP.bay_diameter_m / 2, PALLET.diameter_m / 2])) {
    for (const [, vertical, horizontal, depth] of orientations) {
      if (!needsOffset(h, vertical, horizontal, depth, hull, radius)) continue;
      measure ??= measureDesignHull(design, 'stowed');
      let probes = 0;
      const shifted = offsetHull((...args) => {
        probes++;
        return measure(...args);
      }, center, vertical, h, radius);
      (offsets[radius] ??= {})[vertical] = { probes, shifted };
    }
  }
  return offsets;
}

function cargoOrientations(item, radius, height, offsetBudget) {
  const h = item.size.map((n) => n / 2);
  const upright = [], tilted = [];
  let measure;
  let offsetLimited = false;
  const probe = (center, axis, limit) => {
    const cost = item.parts_count ?? LIMITS.max_parts;
    if (offsetBudget.remaining < cost) {
      offsetLimited = true;
      return Infinity;
    }
    offsetBudget.remaining -= cost;
    measure ??= (item.measureHull ?? (() => measureDesignHull(item.design, item.state)))();
    return measure(center, axis, limit);
  };
  // Apply the manifest tilt before yaw. X goes up for +Z rotation,
  // and Z goes up for -X rotation.
  for (const [tilt, vertical, horizontal, depth] of orientations) {
    const dy = 2 * h[vertical];
    const hx = h[horizontal], hz = h[depth];
    if (dy > height + EPSILON) continue;
    const boxFits = hx * hx + hz * hz <= (radius + EPSILON) ** 2;
    let reach = item.hull?.['xyz'[vertical]];
    let targetX = 0, targetZ = 0;
    if (!boxFits && !(reach <= radius + EPSILON)) {
      if (Math.max(hx, hz) > radius + EPSILON || !item.center) continue;
      const stored = item.hullOffsets?.[radius]?.[vertical];
      let shifted;
      if (stored) {
        const cost = item.parts_count ?? LIMITS.max_parts;
        const available = Math.floor(offsetBudget.remaining / cost);
        offsetBudget.remaining -= Math.min(available, stored.probes) * cost;
        if (available < stored.probes) offsetLimited = true;
        else shifted = stored.shifted;
      } else if (item.design || item.measureHull) {
        shifted = offsetHull(probe, item.center, vertical, h, radius);
      }
      if (!shifted) continue;
      reach = shifted.reach;
      targetX = shifted.offset[horizontal] * (tilt === 'z' ? 1 : -1);
      targetZ = shifted.offset[depth] * (tilt === 'x' ? 1 : -1);
    }
    const space = tilt === 'none' ? upright : tilted;
    const clearance = reach <= radius + EPSILON ? radius + EPSILON - reach : -1;
    space.push({ hx, hz, dy, angle: 0, tilt, clearance, targetX, targetZ });
    if (hx !== hz || targetX || targetZ) {
      space.push({ hx: hz, hz: hx, dy, angle: 90, tilt, clearance, targetX: targetZ, targetZ: -targetX });
    }
    // Half turns only change the wall test for off-centre hulls.
    if (targetX || targetZ) {
      space.push({ hx, hz, dy, angle: 180, tilt, clearance, targetX: -targetX, targetZ: -targetZ });
      space.push({ hx: hz, hz: hx, dy, angle: 270, tilt, clearance, targetX: -targetZ, targetZ: targetX });
    }
  }
  const compact = upright.length ? tilted.filter(({ hx, hz }) => hx * hz <= 0.75 * h[0] * h[2]) : [];
  return { ...item, upright, tilted, compact, offsetLimited };
}

function findPosition(level, orientations, radius, height, mode) {
  const { spaces, y } = level;
  const radiusSquared = (radius + EPSILON) ** 2;
  let best, bestX, bestZ, bestScore = Infinity;
  for (const orientation of orientations) {
    const { hx, hz, dy, clearance, targetX, targetZ } = orientation;
    if (y + dy > height + EPSILON) continue;
    // Small boxes follow straight edges so their tops can form larger decks.
    const byWall = mode === 'wall' && y === 0 && Math.min(hx, hz) >= radius / 8;
    for (const space of spaces) {
      const xmin = space.x0 + hx, xmax = space.x1 - hx;
      const zmin = space.z0 + hz, zmax = space.z1 - hz;
      if (xmin > xmax + EPSILON || zmin > zmax + EPSILON) continue;

      let x = clamp(0, xmin, xmax), z = clamp(0, zmin, zmax);
      if (!fitsCylinder(x, z, hx, hz, radiusSquared)) {
        if (clearance < 0) continue;
        x = clamp(targetX, xmin, xmax);
        z = clamp(targetZ, zmin, zmax);
        if ((x - targetX) ** 2 + (z - targetZ) ** 2 > clearance ** 2) continue;
      } else if (byWall) {
        const limitX = Math.sqrt(Math.max(0, radius ** 2 - (Math.abs(z) + hz) ** 2)) - hx;
        const limitZ = Math.sqrt(Math.max(0, radius ** 2 - (Math.abs(x) + hx) ** 2)) - hz;
        const edgeX = clamp(xmin + xmax > 0 ? limitX : -limitX, xmin, xmax);
        const edgeZ = clamp(zmin + zmax > 0 ? limitZ : -limitZ, zmin, zmax);
        const canMoveX = fitsCylinder(edgeX, z, hx, hz, radiusSquared);
        const canMoveZ = fitsCylinder(x, edgeZ, hx, hz, radiusSquared);
        if (canMoveX && (!canMoveZ || edgeX * edgeX + z * z >= x * x + edgeZ * edgeZ)) x = edgeX;
        else if (canMoveZ) z = edgeZ;
      }

      const distance = x * x + z * z;
      const score = byWall ? -distance : distance;
      if (score < bestScore - EPSILON) {
        best = orientation;
        bestX = x;
        bestZ = z;
        bestScore = score;
      }
    }
  }
  if (best) return { ...best, x: bestX, z: bestZ, score: bestScore };
}

function findPlacement(levels, orientations, radius, height, mode) {
  if (!orientations.length) return;
  let best, level;
  for (const candidate of levels) {
    const next = findPosition(candidate, orientations, radius, height, mode);
    if (next && (!best || next.score < best.score - EPSILON)) {
      best = next;
      level = candidate;
      if (mode !== 'stack' || next.score <= EPSILON) break;
    }
  }
  if (best) return { level, position: best };
}

function packInOrder(ordered, radius, height, floor, mode, payload, tryCompact = false) {
  const levels = [{ y: 0, spaces: [{ x0: -floor, x1: floor, z0: -floor, z1: floor }] }];
  const placements = [];
  const failures = [];
  let packedMass = 0;
  let volume = 0;
  let massHeight = 0;
  let tilts = 0;
  let canRetry = false;
  for (const item of ordered) {
    const { design_id, qty, fragile, upright, tilted, compact, reason } = item;
    if (!qty) continue;
    if (reason && !item.size) {
      failures.push({ design_id, qty, reason });
      continue;
    }
    const [length, heightAsDesigned, width] = item.size;
    const mass = item.mass_kg ?? 0;
    let piece = 0;
    for (; piece < qty; piece++) {
      if (packedMass + (piece + 1) * mass > payload + EPSILON) {
        failures.push({ design_id, qty: qty - piece, reason: 'mass' });
        break;
      }
      if (reason) {
        failures.push({ design_id, qty, reason });
        break;
      }
      const found = (tryCompact && findPlacement(levels, compact, radius, height, mode)) ||
        findPlacement(levels, upright, radius, height, mode) ||
        findPlacement(levels, tilted, radius, height, mode);
      if (!found) {
        failures.push({ design_id, qty: qty - piece, reason: item.offsetLimited ? 'packing_budget' : 'footprint' });
        canRetry = true;
        break;
      }

      const { level, position: { x, z, hx, hz, dy, angle, tilt } } = found;
      const box = { x0: x - hx, x1: x + hx, z0: z - hz, z1: z + hz };
      // Each rectangle has 100% support, all the way down to the floor.
      // Placing here raises that part of the surface without leaving a void.
      level.spaces = removeFootprint(level.spaces, box);
      if (level.spaces.length === 0) levels.splice(levels.indexOf(level), 1);
      const top = level.y + dy;
      if (!fragile && top < height - EPSILON) {
        let index = levels.findIndex(({ y }) => y >= top - EPSILON);
        if (index === -1) index = levels.length;
        if (levels[index]?.y <= top + EPSILON) {
          addTop(levels[index].spaces, box);
        } else {
          levels.splice(index, 0, { y: top, spaces: [box] });
        }
      }
      placements.push({ design_id, pos: [x, level.y + dy / 2, z], rot_y: angle, tilt });
      volume += length * heightAsDesigned * width;
      if (tilt !== 'none') tilts++;
      massHeight += (item.mass_kg ?? 0) * (level.y + dy / 2);
    }
    packedMass += piece * mass;
  }
  return { placements, failures, volume, massHeight, tilts, canRetry };
}

function sortByFootprint(a, b) {
  const [ax, ay, az] = a.size ?? [0, 0, 0];
  const [bx, by, bz] = b.size ?? [0, 0, 0];
  return bx * bz - ax * az || by - ay ||
    a.design_id.localeCompare(b.design_id);
}

function pack(items, ship, payload, offsetParts = Infinity) {
  const radius = ship.bay_diameter_m / 2;
  const height = ship.bay_height_m;
  const offsetBudget = { remaining: offsetParts };
  const prepared = items.map((item) => {
    if (item.reason) return { ...item, upright: [], tilted: [], compact: [] };
    const ready = cargoOrientations(item, radius, height, offsetBudget);
    if (!ready.upright.length && !ready.tilted.length) {
      const unbounded = cargoOrientations(item, radius, Infinity, offsetBudget);
      if (ready.offsetLimited || unbounded.offsetLimited) ready.reason = 'packing_budget';
      else ready.reason = unbounded.upright.length || unbounded.tilted.length ? 'height' : 'footprint';
    }
    return ready;
  });
  // A rotated part's conservative box can be wider than the bay even though
  // its hull fits. The wall check still covers every piece on this floor.
  let floor = radius;
  for (const { upright, tilted } of prepared) {
    for (const { hx, hz } of upright) floor = Math.max(floor, hx, hz);
    for (const { hx, hz } of tilted) floor = Math.max(floor, hx, hz);
  }
  const byMass = prepared.slice().sort((a, b) => (b.mass_kg ?? 0) - (a.mass_kg ?? 0) || sortByFootprint(a, b));
  let best = packInOrder(byMass, radius, height, floor, 'wall', payload);
  if (best.canRetry) {
    // A wide base or a stack near the axis can leave room for pieces that
    // a floor-first, mass-ordered pass could not place.
    const byArea = prepared.slice().sort(sortByFootprint);
    for (const [order, mode] of [[byMass, 'low'], [byArea, 'wall'], [byArea, 'low'], [byArea, 'stack']]) {
      const attempt = packInOrder(order, radius, height, floor, mode, payload);
      if (attempt.placements.length > best.placements.length ||
          (attempt.placements.length === best.placements.length &&
           (attempt.volume > best.volume + EPSILON ||
            (Math.abs(attempt.volume - best.volume) <= EPSILON &&
             (attempt.tilts < best.tilts || (attempt.tilts === best.tilts && attempt.massHeight < best.massHeight)))))) {
        best = attempt;
      }
      if (!attempt.canRetry) break;
    }
    if (best.canRetry && prepared.some(({ compact }) => compact.length)) {
      const attempt = packInOrder(byArea, radius, height, floor, 'low', payload, true);
      if (attempt.placements.length > best.placements.length) best = attempt;
    }
  }
  return best;
}

export function packCargo(items, ship = STARSHIP) {
  const { placements, failures } = pack(items, ship, Infinity);
  return { placements, unplaced: [...new Set(failures.map(({ design_id }) => design_id))] };
}

export function packLoad(items, envelope) {
  if (pieceCount(items) > envelope.max_pieces) {
    return {
      placements: [],
      failures: items.map(({ design_id, qty }) => ({ design_id, qty, reason: 'piece_limit' })),
    };
  }
  const offsetParts = envelope === PALLET_LOAD ? OFFSET_PART_BUDGET / PALLET.count : OFFSET_PART_BUDGET;
  const { placements, failures } = pack(items, envelope, envelope.payload_kg, offsetParts);
  return { placements, failures };
}
