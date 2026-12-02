// Where the stones of a site lie, from pebbles to boulders the size of a
// house. A pure function of the site: the browser draws them (rocks.js) and
// the server's route planner steers round the big ones.
//
// Three sizes, each scattered on its own grid of tiles:
//   small    0.05 - 0.55 m   16 m tiles
//   medium   0.55 - 2.4 m    64 m tiles
//   large    2.4 - 9 m       256 m tiles
// Where they lie follows the ground: thick under cliffs and on talus, in a ring
// round young craters and across their ejecta, in fields on rocky ground, thin
// on dust, none on the pads or the ground kept for building. At Korolev the
// rubble under the ice cliff, and on the stretches of it that have come down, is ice.
import { sin, cos, atan, hypot, pow } from './math.js';
import { smooth, hash, u01 } from './field.js';

export const TIERS = [
  { size: 16, cand: 26, seed: 5 },
  { size: 64, cand: 30, seed: 6 },
  { size: 256, cand: 20, seed: 7 },
];
/** A stone stops a vehicle as a sphere of this radius about this point (the same sphere the rover's physics is given). */
export const stoneRadius = (r) => (r.sx + r.sz) * 0.5 * (r.kind === 2 ? 0.9 : 0.95);
export const stoneCentreY = (r) => r.y - r.sy * r.sink + (r.kind === 2 ? 0 : 0.1 * r.sy);

/**
 * field: the height field (field.js).
 * Returns { scatter(T, tx, tz), obstacles(x0, z0, x1, z1, minRadius), forget() }.
 */
export function createStones(field) {
  const { H, tag, soilAt, slopeDeg, flatAt, iceDist, broad, polar, works } = field;
  /**
   * How much taller the broad ground (the data and the landmarks, no small relief)
   * gets within reach of (x, z): 1 at the foot of a cliff. Four looks round the
   * point, turned by `turn` so that neighbours do not all look the same way.
   */
  function footAt(x, z, reach, turn) {
    const y = broad(x, z), r0 = tag.rock, r1 = tag.talus;
    let up = 0;
    for (let k = 0; k < 4; k++) {
      const a = k * 1.5708 + turn, d = broad(x + cos(a) * reach, z + sin(a) * reach) - y;
      if (d > up) up = d;
    }
    tag.rock = r0; tag.talus = r1;
    return smooth(reach * 0.28, reach * 0.6, up);
  }
  const held = { rock: 0, talus: 0, rim: 0, fill: 0, crev: 0, apron: 0, bare: 0, rockN: NaN, maskN: NaN };
  /**
   * The stones of tile (tx, tz) of size T, in the order they are drawn:
   * [{ x, z, y, rad, sx, sy, sz, rot, tilt, kind (0 stone, 1 boulder, 2 slab), col, sink, id }].
   */
  function scatter(T, tx, tz) {
    const tier = TIERS[T], S = tier.size, list = [];
    for (let i = 0; i < tier.cand; i++) {
      const h = hash(tx * 31 + i, tz, tier.seed);
      const x = (tx + u01(h, 1)) * S, z = (tz + u01(h, 2)) * S;
      const id = iceDist(x, z);
      // No stones on worked ground or under what stands on the site: the machines cleared them.
      if (id > 150 || (works && works.clear(x, z, 0))) continue;
      const cell = T === 0 ? 0.25 : T === 1 ? 1 : 2;
      const y = H(x, z, cell);
      // ... nor on a batter: the scatter begins again where the ground is as it lay.
      if (tag.lift > 0.02 || tag.lift < -0.02) continue;
      // On the ice only the rubble of a fallen stretch of cliff carries blocks.
      const fall = tag.fall;
      if (id > (T === 0 ? -3 : 2) && fall < 0.25) continue;
      const rim = tag.rim, tal = Math.max(tag.talus, tag.apron, fall), apron = tag.apron, fill = tag.fill;
      held.rock = tag.rock; held.talus = tag.talus; held.rim = rim; held.fill = fill; held.apron = apron; held.bare = tag.bare; held.rockN = tag.rockN; held.maskN = tag.maskN;
      const u3 = u01(h, 3);
      let dens, big, soil;
      if (T === 0) {
        soil = soilAt(x, z, slopeDeg(x, z), held);
        dens = soil < 1 ? 0.04 + 0.2 * soil : 0.24 + 0.76 * (soil - 1);
        dens = Math.max(dens, 0.5 * rim, 0.45 * tal) * (1 - 0.5 * fill);
        big = pow(u01(h, 4), 4);
      } else {
        // A big stone needs a reason to be there. With none in sight (no rim, no talus) most
        // candidates fail whatever the ground does: those are let go before the ground is asked.
        if (tal <= 0.3 && rim <= 0 && u3 > (T === 1 ? 0.95 : 0.54)) continue;
        const foot = tal > 0.3 ? tal : footAt(x, z, T === 1 ? 14 : 34, u01(h, 12) * 1.5708);
        const near = id > -60 && fall < 0.25;
        // Most candidates fail on what is already known: do not measure the slope for those.
        if (u3 > (T === 1 ? 0.27 + 0.7 * rim + 0.8 * Math.max(foot, tal) : 0.04 + 0.25 * rim * rim + 0.5 * Math.max(foot, tal))) continue;
        const e = cell * 2, hx = H(x + e, z, cell) - y, hz = H(x, z + e, cell) - y;
        soil = soilAt(x, z, atan(hypot(hx, hz) / e) * 57.2958, held);
        if (foot <= 0 && rim <= 0 && soil < 1.05 && u3 > 0.03) continue;
        const field2 = smooth(0.25, 0.6, u01(hash(Math.floor(x / 190), Math.floor(z / 190), 41), 1) + 0.25 * (soil - 1));
        dens = T === 1
          ? 0.02 + 0.22 * field2 * Math.max(0, soil - 0.9) + 0.7 * rim + 0.8 * Math.max(foot, tal) * (near ? 0.45 : 1)
          : 0.006 + 0.03 * field2 + 0.25 * rim * rim + 0.5 * Math.max(foot, tal) * (near ? 0.22 : 1);
        dens *= 1 - 0.92 * flatAt(x, z);
        big = pow(u01(h, 4), foot > 0.5 && id < -45 ? 1.7 : 2.8);
      }
      if (u3 > dens) continue;
      const lo = T === 0 ? 0.06 : T === 1 ? 0.55 : 2.4, hi = T === 0 ? (soil > 1.3 || rim > 0.3 ? 1.1 : 0.6) : T === 1 ? 2.4 : 9;
      const rad = lo + (hi - lo) * big;
      // (A boulder is as wide as it is: none whose body would reach onto the works either.)
      if (T > 0 && works && works.clear(x, z, rad * 1.25)) continue;
      const slab = T > 0 && u01(h, 7) < (tal > 0.3 ? 0.6 : 0.35);
      const icy = polar && id > -55 && (id > 0 || u01(h, 8) < 0.8);
      const sy = slab ? 0.5 + 0.4 * u01(h, 9) : (T === 2 ? 0.6 : 0.72) + 0.38 * u01(h, 9), sx = 0.85 + 0.4 * u01(h, 10), sz = 0.8 + 0.35 * u01(h, 11);
      list.push({
        x, z, y, rad, sx: rad * sx, sy: rad * sy, sz: rad * sz,
        rot: u01(h, 5) * 6.283, tilt: (u01(h, 6) - 0.5) * (slab ? 0.5 : 0.7),
        kind: T === 0 ? 0 : slab ? 2 : 1, col: icy ? 4 + ((h >>> 3) % 3) : (h >>> 3) % 4, sink: slab ? 0.22 : 0.3, id: i,
      });
    }
    return list;
  }

  // The larger two sizes, kept by tile for obstacles(): the route planner asks for the same ground again and again.
  const kept = [null, new Map(), new Map()], KEEP = [0, 4096, 1024];
  function tileOf(T, tx, tz) {
    const k = (tx + 32768) * 65536 + (tz + 32768), m = kept[T];
    let t = m.get(k);
    if (!t) {
      if (m.size >= KEEP[T]) m.delete(m.keys().next().value);
      t = scatter(T, tx, tz).map((r) => ({ x: r.x, y: stoneCentreY(r), z: r.z, radius: stoneRadius(r) }));
      m.set(k, t);
    }
    return t;
  }
  /**
   * The stones a vehicle cannot drive over, as spheres [{ x, y, z, radius }]:
   * every stone of radius >= minRadius (0.8 m unless given; nothing under 0.5 m
   * is looked for) any part of which lies over the box.
   */
  function obstacles(x0, z0, x1, z1, minRadius = 0.8, out = []) {
    for (let T = 1; T < TIERS.length; T++) {
      const S = TIERS[T].size, reach = T === 1 ? 3 : 11;
      for (let tz = Math.floor((z0 - reach) / S); tz <= Math.floor((z1 + reach) / S); tz++) for (let tx = Math.floor((x0 - reach) / S); tx <= Math.floor((x1 + reach) / S); tx++) {
        const list = tileOf(T, tx, tz);
        for (let i = 0; i < list.length; i++) {
          const r = list[i];
          if (r.radius >= minRadius && r.x + r.radius > x0 && r.x - r.radius < x1 && r.z + r.radius > z0 && r.z - r.radius < z1) out.push(r);
        }
      }
    }
    return out;
  }
  /** The pads have changed: what was kept for obstacles() may no longer hold. */
  const forget = () => { kept[1].clear(); kept[2].clear(); };
  return { scatter, obstacles, forget };
}
