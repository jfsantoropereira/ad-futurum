// Which leg of its pallet run a carrier is on, read from its program (machines.js draws the pallet by it),
// plus a lightweight sync registry so open ship cranes (base.js) can coordinate drop height and phase
// when a carrier is parked or loading at a ship's apron.

const NEAR_FROM_M = 8;
const SYNC_DROP_M = 14;
const LIVE_STALE_MS = 30000;
const CARRIER_DECK_Y = 1.66; // matches machines.js pallet mount height on a carrier

const siteCarriers = new Map(); // siteId -> { owner, list: Array<CarrierEntry> }
const liveCarriers = [];        // entries observed via palletRun().leg()

function dist2d(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function waitAtFromSeconds(program, from) {
  if (!Array.isArray(program) || !Array.isArray(from)) return 180;
  let at = from, found = null;
  const walk = (steps, detour) => {
    for (const s of steps || []) {
      if (s.kind === 'go_to' && Array.isArray(s.pos)) at = s.pos;
      else if (s.kind === 'wait' && !detour && dist2d(at, from) < NEAR_FROM_M && Number.isFinite(s.seconds)) {
        found = s.seconds;
      } else if (s.kind === 'if') walk(s.then, true);
      else if (s.kind === 'repeat') walk(s.steps, detour);
    }
  };
  walk(program, false);
  return found ?? 180;
}

/**
 * Registers carrier machines from a site layout so ship cranes know which drop zones
 * are served by carriers (and where they park when the sim engine is offline).
 */
export function registerCarrierSite(siteId, layout, owner = null) {
  if (!siteId) return;
  const list = [];
  for (const m of layout?.machines || []) {
    if (!m?.cargo || !Array.isArray(m.cargo.from)) continue;
    list.push({
      key: m.key || null,
      from: [m.cargo.from[0], m.cargo.from[1]],
      to: Array.isArray(m.cargo.to) ? [m.cargo.to[0], m.cargo.to[1]] : null,
      parkPos: Array.isArray(m.pos) ? [m.pos[0], m.pos[1]] : null,
      waitSec: waitAtFromSeconds(m.program, m.cargo.from),
      lastPos: null,
      lastLeg: 0,
      lastSeenMs: 0,
    });
  }
  if (list.length) siteCarriers.set(siteId, { owner, list });
  else {
    const prev = siteCarriers.get(siteId);
    if (!prev || owner == null || prev.owner === owner) siteCarriers.delete(siteId);
  }
}

/** Removes registered carrier entries when a site base is disposed. */
export function unregisterCarrierSite(siteId, owner = null) {
  if (!siteId) return;
  const prev = siteCarriers.get(siteId);
  if (!prev) return;
  if (owner == null || prev.owner === owner) siteCarriers.delete(siteId);
}

function updateRegisteredCarrier(from, pos, leg, nowMs) {
  for (const { list } of siteCarriers.values()) {
    for (const c of list) {
      if (dist2d(c.from, from) < 2) {
        c.lastPos = [pos[0], pos[1]];
        c.lastLeg = leg;
        c.lastSeenMs = nowMs;
      }
    }
  }
}

/**
 * Queries whether a carrier is parked or loading at an open ship's apron drop zone.
 * Ship frame: +X is bay door direction; rot is Y rotation (counter-clockwise from +X).
 * Returns { active, waiting, dropY, phase, carrierKey }.
 */
export function carrierSyncAt(shipX, shipZ, reach, rot, nowMs = performance.now(), siteId = null) {
  const dropX = shipX + Math.cos(rot) * reach;
  const dropZ = shipZ - Math.sin(rot) * reach;
  const drop = [dropX, dropZ];

  const candidates = siteId
    ? (siteCarriers.get(siteId)?.list ?? [])
    : [...Array.from(siteCarriers.values()).flatMap((e) => e.list), ...liveCarriers];

  let match = null;
  let bestD = SYNC_DROP_M;
  for (const c of candidates) {
    const d = dist2d(c.from, drop);
    if (d < bestD) {
      bestD = d;
      match = c;
    }
  }
  if (!match) return { active: false, waiting: false, dropY: 0, phase: null, carrierKey: null };

  const liveFresh = match.lastSeenMs > 0 && (nowMs - match.lastSeenMs) < LIVE_STALE_MS;
  if (liveFresh) {
    // Only lower onto the carrier deck when the carrier is actually at the drop stand (within NEAR_FROM_M) and empty/waiting.
    const atDropEmpty = match.lastLeg < 0 && match.lastPos && dist2d(match.lastPos, drop) < NEAR_FROM_M;
    const departingLoaded = match.lastLeg > 0;
    if (atDropEmpty) {
      return { active: true, waiting: true, dropY: CARRIER_DECK_Y, phase: null, carrierKey: match.key };
    }
    if (departingLoaded) {
      return { active: false, waiting: false, dropY: 0, phase: null, carrierKey: match.key };
    }
  }

  // Fallback when engine is offline / parked: check if layout parks the carrier right under the drop zone.
  const parkedAtDrop = match.parkPos && dist2d(match.parkPos, drop) < NEAR_FROM_M;
  if (parkedAtDrop) {
    return { active: true, waiting: true, dropY: CARRIER_DECK_Y, phase: null, carrierKey: match.key };
  }
  return { active: false, waiting: false, dropY: 0, phase: null, carrierKey: match.key };
}

/**
 * A carrier's pallet run, from its program in the layout: the places it drives to on the way out
 * with a pallet (after its stand at the ship) and on the way back without (after its stand in the
 * yard, and on a detour to charge). The engine carries no pallets: this says only which leg of
 * its own program a carrier is on, which the plan it is driving shows.
 * The way out is also the way to the battery banks when it goes to charge (it turns off near the end):
 * a place on both is told apart by the charge the carrier has, for it goes to charge only below the
 * reserve its program names.
 * Returns { leg(pos, low) -> 1 loaded | -1 empty | 0 not told } (low: its battery is under the reserve), or null.
 */
export function palletRun(program, cargo) {
  if (!Array.isArray(program) || !cargo) return null;
  const near = (p, q, r = 8) => Math.hypot(p[0] - q[0], p[1] - q[1]) < r;
  const loaded = [], empty = [];
  let at = cargo.from, carrying = false, reserve = 0.25;
  const walk = (steps, detour) => {
    for (const s of steps || []) {
      if (s.kind === 'go_to' && Array.isArray(s.pos)) { (carrying && !detour ? loaded : empty).push(s.pos); at = s.pos; }
      else if (s.kind === 'wait' && !detour) { if (near(at, cargo.from)) carrying = true; else if (near(at, cargo.to)) carrying = false; }
      else if (s.kind === 'if') { if (s.condition?.kind === 'battery_below' && s.condition.fraction > 0) reserve = s.condition.fraction; walk(s.then, true); }
      else if (s.kind === 'repeat') walk(s.steps, detour);
    }
  };
  walk(program, false);
  const on = (p, list) => list.some((q) => near(p, q, 1.5));

  // Track live carrier legs if this carrier matches a cargo.from drop site.
  let liveEntry = null;
  if (Array.isArray(cargo.from)) {
    liveEntry = liveCarriers.find((c) => dist2d(c.from, cargo.from) < 2) || null;
    if (!liveEntry) {
      liveEntry = {
        key: null,
        from: [cargo.from[0], cargo.from[1]],
        to: Array.isArray(cargo.to) ? [cargo.to[0], cargo.to[1]] : null,
        parkPos: null,
        waitSec: waitAtFromSeconds(program, cargo.from),
        lastPos: null,
        lastLeg: 0,
        lastSeenMs: 0,
      };
      liveCarriers.push(liveEntry);
      if (liveCarriers.length > 32) liveCarriers.shift();
    }
  }

  return {
    reserve,
    leg: (p, low) => {
      const a = on(p, loaded), b = on(p, empty);
      const res = a && b ? (low ? -1 : 1) : a ? 1 : b ? -1 : 0;
      if (liveEntry && Array.isArray(p)) {
        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        liveEntry.lastPos = [p[0], p[1]];
        liveEntry.lastLeg = res;
        liveEntry.lastSeenMs = nowMs;
        updateRegisteredCarrier(liveEntry.from, p, res, nowMs);
      }
      return res;
    },
  };
}
