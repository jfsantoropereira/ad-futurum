// How landed.js turns a site's public reactor positions into small /things reads.
// /api/sites/<site>/things caps radius_m at 128 m, while a site's public reactors
// stand kilometres apart: group any within reach of one circle and query each group.

export const MAX_THINGS_RADIUS_M = 128;
const MIN_RADIUS_M = 16;
const PAD_M = 2;

function boundsCenter(pts) {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const [x, z] of pts) {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
  }
  const x = Math.round((x0 + x1) / 2);
  const z = Math.round((z0 + z1) / 2);
  let spread = 0;
  for (const [px, pz] of pts) spread = Math.max(spread, Math.hypot(px - x, pz - z));
  return { x, z, spread };
}

/**
 * Chooses a small list of /things queries ({ x, z, radius_m }) covering every
 * valid reactor position, each within maxRadius (128 m by default).
 * Accepts rows from GET /api/sites/<site>/reactors, positions from
 * content/landing/<site>.json, or bare [x, z] pairs.
 */
export function reactorQueries(entries, { maxRadius = MAX_THINGS_RADIUS_M, minRadius = MIN_RADIUS_M, pad = PAD_M, cam = null } = {}) {
  const pts = [];
  for (const entry of entries || []) {
    const p = Array.isArray(entry) ? entry : entry?.pos;
    if (Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])) pts.push([p[0], p[1]]);
  }
  if (!pts.length) return [];
  const cap = Math.max(1, Math.floor(maxRadius));
  const floor = Math.min(cap, Math.max(1, Math.ceil(minRadius)));
  const used = new Array(pts.length).fill(false);
  const queries = [];
  for (let i = 0; i < pts.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const group = [pts[i]];
    for (let j = i + 1; j < pts.length; j++) {
      if (used[j]) continue;
      const trial = [...group, pts[j]];
      const { spread } = boundsCenter(trial);
      if (Math.ceil(spread) + pad <= cap) {
        group.push(pts[j]);
        used[j] = true;
      }
    }
    const { x, z, spread } = boundsCenter(group);
    queries.push({ x, z, radius_m: Math.min(cap, Math.max(floor, Math.ceil(spread) + pad)) });
  }
  if (cam) {
    const cx = Array.isArray(cam) ? cam[0] : cam.x;
    const cz = Array.isArray(cam) ? cam[1] : cam.z;
    if (Number.isFinite(cx) && Number.isFinite(cz)) {
      queries.sort((a, b) => Math.hypot(a.x - cx, a.z - cz) - Math.hypot(b.x - cx, b.z - cz));
    }
  }
  return queries;
}
