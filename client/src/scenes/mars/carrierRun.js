// Which leg of its pallet run a carrier is on, read from its program (machines.js draws the pallet by it).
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
  return { reserve, leg: (p, low) => { const a = on(p, loaded), b = on(p, empty); return a && b ? (low ? -1 : 1) : a ? 1 : b ? -1 : 0; } };
}
