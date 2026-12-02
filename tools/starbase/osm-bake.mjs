// Turns two Overpass extracts into client/src/scenes/starbase/layout.js.
// Local frame: metres, x east, y north, origin at SITES.starbase.
//   node tools/starbase/osm-bake.mjs <near.json> <wide.json> <out.js>
// near: everything inside the launch site bbox. wide: river, coast, highway, water.
// Both come from the Overpass API (send a User-Agent, it refuses requests without one):
//   near:  (way(25.985,-97.170,26.005,-97.145);node(same)[~"."~"."];relation(same););out tags center geom;
//          then replace relations 12733792, 16815435, 20300851, 20223229, 20413635, 16809079
//          with the result of  relation(id:...);out geom;  (the first query returns them without members)
//   wide:  bbox 25.93,-97.26,26.03,-97.13: way[waterway=river]; way[natural=coastline];
//          way[highway][ref="TX 4"]; way[natural=water]; relation[natural=water]; way[building][name]; out tags geom;
import fs from 'node:fs';
const [nearFile, wideFile, outFile] = process.argv.slice(2);
const lat0 = 25.9968, lon0 = -97.1553;
const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110574;
const near = JSON.parse(fs.readFileSync(nearFile, 'utf8')).elements;
const wide = JSON.parse(fs.readFileSync(wideFile, 'utf8')).elements;
const xy = (g) => g.map((p) => [(p.lon - lon0) * kx, (p.lat - lat0) * ky]);
const r1 = (v) => Math.round(v * 10) / 10, r0 = (v) => Math.round(v);
const flat = (pts, f = r1) => pts.flatMap((p) => [f(p[0]), f(p[1])]);

function simplify(pts, tol) {
  if (pts.length < 4) return pts;
  const f = pts[0], l = pts[pts.length - 1];
  if (Math.hypot(f[0] - l[0], f[1] - l[1]) < 0.01) {
    // Closed ring: split at the point farthest from the start, simplify both halves, drop the repeated end.
    let far = 0, fi = 0;
    pts.forEach((p, i) => { const d = Math.hypot(p[0] - f[0], p[1] - f[1]); if (d > far) { far = d; fi = i; } });
    return simplifyOpen(pts.slice(0, fi + 1), tol).concat(simplifyOpen(pts.slice(fi), tol).slice(1, -1));
  }
  return simplifyOpen(pts, tol);
}
function simplifyOpen(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop(); let worst = 0, wi = -1;
    const [ax, ay] = pts[a], [bx, by] = pts[b]; const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1;
    for (let i = a + 1; i < b; i++) { const d = Math.abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / L; if (d > worst) { worst = d; wi = i; } }
    if (worst > tol) { keep[wi] = 1; stack.push([a, wi], [wi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}
const area = (pts) => { let a = 0; for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; };
const centre = (pts) => { let x = 0, y = 0; for (const p of pts) { x += p[0]; y += p[1]; } return [x / pts.length, y / pts.length]; };

/** Smallest rectangle around a footprint: centre, long side, short side, heading of the long side. */
function rect(pts) {
  let best = null;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = Math.atan2(pts[i + 1][1] - pts[i][1], pts[i + 1][0] - pts[i][0]);
    const c = Math.cos(a), s = Math.sin(a);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const p of pts) { const u = p[0] * c + p[1] * s, v = -p[0] * s + p[1] * c; u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
    const A = (u1 - u0) * (v1 - v0);
    if (!best || A < best.A) best = { A, a, u: (u0 + u1) / 2, v: (v0 + v1) / 2, w: u1 - u0, d: v1 - v0, c, s };
  }
  let { a, w, d } = best;
  const x = best.u * best.c - best.v * best.s, y = best.u * best.s + best.v * best.c;
  if (d > w) { [w, d] = [d, w]; a += Math.PI / 2; }
  a = ((a % Math.PI) + Math.PI) % Math.PI;
  return [r1(x), r1(y), r1(w), r1(d), Math.round(a * 1000) / 1000];
}

function chain(lines) {
  // Joins way pieces that share end points into one line, west to east.
  const segs = lines.map((l) => l.slice());
  let out = segs.shift();
  const near2 = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1.5;
  for (let guard = 0; guard < 500 && segs.length; guard++) {
    let hit = false;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i], a = out[0], b = out[out.length - 1];
      if (near2(b, s[0])) out = out.concat(s.slice(1));
      else if (near2(b, s[s.length - 1])) out = out.concat(s.slice().reverse().slice(1));
      else if (near2(a, s[s.length - 1])) out = s.concat(out.slice(1));
      else if (near2(a, s[0])) out = s.slice().reverse().concat(out.slice(1));
      else continue;
      segs.splice(i, 1); hit = true; break;
    }
    if (!hit) break;
  }
  if (out[0][0] > out[out.length - 1][0]) out.reverse();
  return out;
}

const ways = (els, test) => els.filter((e) => e.type === 'way' && e.geometry && test(e.tags || {}, e));
const rels = (els, test) => els.filter((e) => e.type === 'relation' && e.members && test(e.tags || {}, e));
const outer = (r) => chain(r.members.filter((m) => m.geometry && m.role !== 'inner').map((m) => xy(m.geometry)));

// ---- far features
const hwy = ways(wide, (t) => t.ref === 'TX 4' && t.junction !== 'roundabout');
const hwyNear = ways(near, (t) => t.ref === 'TX 4' && t.junction !== 'roundabout');
const byId = new Map([...hwy, ...hwyNear].map((w) => [w.id, w]));
const highway = simplify(chain([...byId.values()].map((w) => xy(w.geometry))).filter((p) => p[0] > -9000), 1.2);
const beachRoad = simplify(xy(ways(near, (t) => t.ref === 'TX 4' && t.highway === 'unclassified')[0].geometry), 1).sort((a, b) => a[0] - b[0]);
const roundabout = rect(xy(ways(near, (t) => t.junction === 'roundabout')[0].geometry));
const coast = simplify(chain(ways(wide, (t) => t.natural === 'coastline').map((w) => xy(w.geometry))).sort ? chain(ways(wide, (t) => t.natural === 'coastline').map((w) => xy(w.geometry))) : [], 6);
if (coast[0][1] > coast[coast.length - 1][1]) coast.reverse(); // south to north
const rio = simplify(chain(ways(wide, (t) => /Rio Grande/.test(t.name || '')).map((w) => xy(w.geometry))).filter((p) => p[0] > -9000), 8);

const waterPolys = [];
for (const w of [...ways(wide, (t) => t.natural === 'water'), ...ways(near, (t) => t.natural === 'water')]) {
  const p = xy(w.geometry); const [cx, cy] = centre(p);
  if (Math.hypot(cx, cy) > 7000 || Math.abs(area(p)) < 600) continue;
  if (waterPolys.some((q) => q.id === w.id)) continue;
  waterPolys.push({ id: w.id, p: simplify(p, Math.hypot(cx, cy) > 1500 ? 8 : 2) });
}
const bay = rels(near, (t) => t.name === 'Boca Chica Bay').map((r) => simplify(outer(r), 10))[0] || [];
const scrub = [];
for (const w of ways(near, (t) => t.natural === 'scrub')) {
  const p = xy(w.geometry); if (Math.abs(area(p)) < 250) continue;
  scrub.push(simplify(p, 2.5));
}
for (const r of rels(near, (t) => t.natural === 'scrub' && !t.name)) {
  const p = outer(r); if (p.length > 3 && Math.abs(area(p)) < 4e5) scrub.push(simplify(p, 4));
}

// ---- the launch site
const tanks = ways(near, (t) => t.man_made === 'storage_tank').map((w) => {
  const p = xy(w.geometry); const q = rect(p); const c = (w.tags.content || '');
  const kind = /oxygen/.test(c) ? 'lox' : /methane/.test(c) ? 'ch4' : /nitrogen/.test(c) ? 'n2' : /water/.test(c) ? 'h2o' : 'aux';
  return [...q, kind];
});
const skip = /Tower|Starhopper|Flame Trench/;
const buildings = ways(near, (t) => t.building && !t.man_made && !t['construction:aeroway'] && !skip.test(t.name || '') && t.building !== 'rocket' && t.building !== 'roof' && !t['building:part'])
  .map((w) => { const p = xy(w.geometry); if (Math.abs(area(p)) < 25) return null; return [...rect(p), Number(w.tags.height) || 0, w.tags.name || '']; }).filter(Boolean);
const trench = ways(near, (t) => t['construction:aeroway'] === 'flame_trench').map((w) => rect(xy(w.geometry)));
const walls = ways(near, (t) => t.barrier === 'wall' && t.material === 'concrete').map((w) => flat(simplify(xy(w.geometry), 0.8)));
const roads = ways(near, (t) => t.highway === 'service' && t.surface === 'concrete').map((w) => flat(simplify(xy(w.geometry), 0.8)));
const tracks = ways(near, (t) => t.highway === 'track').map((w) => flat(simplify(xy(w.geometry), 4), r0));
const apron = ways(near, (t) => t.aeroway === 'apron' || (t.amenity === 'parking' && t.surface !== 'unpaved')).map((w) => flat(simplify(xy(w.geometry), 0.8)));
const sitePoly = rels(near, (t) => t.aeroway === 'spaceport').map((r) => flat(simplify(outer(r), 1)))[0];
const farm = ways(near, (t) => t.industrial === 'depot').map((w) => flat(simplify(xy(w.geometry), 1)))[0];
const ponds = ways(near, (t) => t.water === 'basin').map((w) => flat(simplify(xy(w.geometry), 1)));
const towers = ways(near, (t) => t.man_made === 'tower').map((w) => { const c = centre(xy(w.geometry).slice(1)); return [r1(c[0]), r1(c[1]), Number(w.tags.height), w.tags.name]; });
const mount2 = rels(near, (t) => t.ref === 'OLM 2').map((r) => rect(outer(r)))[0];
const hopper = ways(near, (t) => t.name === 'Starhopper').map((w) => centre(xy(w.geometry)).map(r1))[0];

const out = {
  highway: flat(highway), beachRoad: flat(beachRoad), roundabout, coast: flat(coast, r0), rio: flat(rio, r0),
  water: waterPolys.map((w) => flat(w.p, r0)), bay: flat(bay, r0), scrub: scrub.map((p) => flat(p, r0)),
  tanks, buildings, trench, walls, roads, tracks, apron, site: sitePoly, farm, ponds, towers, mount2, hopper,
};
const head = `// Real arrangement of the Boca Chica launch site, baked by tools/starbase/osm-bake.mjs.
// Map data (c) OpenStreetMap contributors, ODbL. Do not edit by hand: re-run the tool.
// Metres, x east, y north, origin at SITES.starbase. Lines and outlines are flat [x0, y0, x1, y1, ...].
// Boxes are [x, y, long side, short side, heading of the long side in radians from east, ...].
`;
fs.writeFileSync(outFile, head + 'export const LAYOUT = ' + JSON.stringify(out).replace(/"(\w+)":/g, '\n  $1: ') + ';\n');
for (const [k, v] of Object.entries(out)) console.log(k, Array.isArray(v) ? v.length : v);
console.log('bytes', fs.statSync(outFile).size);
