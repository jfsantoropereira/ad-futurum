// Will one copy of this design pack into an empty pallet or the full bay,
// and how does it stand there? Answered by the server's own packer
// (shared/packer.js) with the same inputs the server
// builds for a manifest row (server/storage.js putStats, server/game.js
// loadCargo), so the stand shows what the server would do, shift and tilt
// included, instead of a cylinder test of our own.
import { packLoad, PALLET_LOAD, cargoHullOffsets } from '@shared/packer.js';
import { STARSHIP, PALLET } from '@shared/constants.js';

// Season 0 shipped Kestrel disassembled; the server refuses this revision (server/game.js)
const FOLDED_KESTREL = 'e9c0fdc2dd6d';
const memo = new WeakMap();   // rec -> { item, pallet, bay }

function cargoItem(rec) {
  const st = rec.stats, stowed = st.states?.stowed ?? st;
  const center = stowed.bbox.min.map((min, i) => min + stowed.bbox.size[i] / 2);
  return {
    design_id: rec.id || 'design', qty: 1, mass_kg: st.mass_kg, cost_J: st.cost_J, parts_count: st.parts_count,
    size: stowed.bbox.size, center, hull: stowed.hull, hullOffsets: cargoHullOffsets(rec.design, stowed),
    reason: rec.id === FOLDED_KESTREL ? 'folding_required' : undefined,
  };
}

function entry(rec) {
  let m = memo.get(rec);
  if (!m) { m = { item: cargoItem(rec) }; memo.set(rec, m); }
  return m;
}

/** { fits, reason, pose: { pos, rot_y, tilt } | null } for 'pallet' or 'bay'. */
export function fitOnStand(kind, rec) {
  if (!rec?.design || !rec.stats?.ok) return { fits: false, reason: 'invalid_design', pose: null };
  const m = entry(rec);
  if (!m[kind]) {
    const { placements, failures } = packLoad([m.item], kind === 'pallet' ? PALLET_LOAD : STARSHIP);
    m[kind] = { fits: failures.length === 0, reason: failures[0]?.reason || null, pose: placements[0] || null };
  }
  return m[kind];
}

/**
 * The pallet a LOAD with slot "any" will reach: the server tries slots from
 * 0 up and takes the first where the pallet with one more copy passes the
 * piece cap, the payload and the packer (server/game.js setCargo). Same
 * steps here, so the rim we light is where the copy lands. recs: Map of
 * design_id -> record for everything on board. null when nothing takes it.
 */
export function nextPallet(manifest, recs, rec) {
  if (!manifest || !rec?.stats?.ok || rec.id === FOLDED_KESTREL) return null;
  const total = (manifest.items || []).reduce((a, it) => a + (it.qty || 0), 0);
  if (total + 1 > STARSHIP.max_pieces) return null;
  for (let s = 0; s < PALLET.count; s++) {
    const qty = new Map();
    for (const it of manifest.items || []) if (it.slot === s) qty.set(it.design_id, (qty.get(it.design_id) || 0) + it.qty);
    qty.set(rec.id, (qty.get(rec.id) || 0) + 1);
    const items = [];
    let pieces = 0, mass = 0, known = true;
    for (const id of [...qty.keys()].sort()) {
      const r = id === rec.id ? rec : recs.get(id);
      if (!r?.stats?.ok) { known = false; break; }
      const n = qty.get(id);
      items.push({ ...entry(r).item, design_id: id, qty: n });
      pieces += n; mass += n * r.stats.mass_kg;
    }
    if (!known || pieces > PALLET_LOAD.max_pieces || mass > PALLET_LOAD.payload_kg + 1e-9) continue;
    if (!packLoad(items, PALLET_LOAD).failures.length) return s;
  }
  return null;
}
