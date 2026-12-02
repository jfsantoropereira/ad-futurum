// Stones on the Mars ground, from pebbles to boulders the size of a house.
//
// Three sizes, each scattered on its own grid of tiles so that big ones can be
// seen from kilometres away without holding every pebble in between:
//   small    0.05 - 0.55 m   16 m tiles    drawn out to about 110 m
//   medium   0.55 - 2.4 m    64 m tiles    drawn out to about 750 m
//   large    2.4 - 9 m       256 m tiles   drawn out to about 3.5 km
// (shorter on a phone: see RANGE). Where they lie follows the ground: thick
// under cliffs and on talus, in a ring round young craters and across their
// ejecta, in fields on rocky ground, thin on dust, none on the pads or the
// ground kept for building. At Korolev the rubble under the ice cliff, and on
// the stretches of it that have come down, is ice.
//
// Three instanced meshes (three draw calls): a 20-face stone for the small
// ones, an 80-face boulder (20 on a phone) and a blocky slab for the rest.
// Flat shaded, with dust lying on the faces that look up.
//
// Cost. A tile is scattered once, its instance matrices with it, and kept
// until it is among the least recently used of its size (CAP). Scattering is
// done a few tiles a frame inside the time the terrain allows (work(deadline));
// redrawing the instance lists is a copy of matrices, done when the camera has
// moved a few metres. What is scattered does not depend on the quality setting:
// near() gives the vehicle the same stones on every device.
import * as THREE from 'three';
import { gradientMap } from '../../gfx/toon.js';
import { CAST_LAYER } from '../../gfx/light.js';
import { hash, u01 } from '../../../../shared/terrain/field.js';
import { TIERS, stoneRadius, stoneCentreY } from '../../../../shared/terrain/stones.js';

const CAP = [900, 1300, 1700];        // tiles kept, per size
const MAX = [2400, 1100, 700];        // instances the meshes can hold: small, boulder, slab
// Per quality: how far each size is drawn, how many of each mesh, and the boulder's faces.
const RANGE = {
  full: { far: [110, 750, 3500], max: [2400, 1100, 700], detail: 1 },
  phone: { far: [80, 520, 2600], max: [1300, 650, 420], detail: 0 },
};

/** An icosphere pushed about by a hash of each corner, flat underneath. */
function stoneGeometry(detail, seed, squash) {
  const g = new THREE.IcosahedronGeometry(1, detail);
  const p = g.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const h = hash(Math.round(x * 97), Math.round(y * 89 + z * 61), seed);
    const k = 1 + (u01(h, 1) - 0.5) * 0.3;
    p.setXYZ(i, x * k, Math.max(y * k * squash, -0.42), z * k * (0.82 + 0.1 * u01(h, 2)));
  }
  g.computeVertexNormals();
  return g;
}
/** A block: a box with its corners pulled in unevenly, wider than tall. */
function slabGeometry(seed) {
  const g = new THREE.BoxGeometry(2, 1.2, 1.5, 2, 1, 2).toNonIndexed();
  const p = g.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const h = hash(Math.round(x * 31), Math.round(y * 57 + z * 23), seed);
    const top = y > 0 ? 0.78 + 0.16 * u01(h, 1) : 1;
    p.setXYZ(i, x * top + (u01(h, 2) - 0.5) * 0.28, y + (u01(h, 3) - 0.5) * (y > 0 ? 0.32 : 0.05), z * top + (u01(h, 4) - 0.5) * 0.26);
  }
  g.computeVertexNormals();
  return g;
}

/**
 * field: the height field (shared/terrain/field.js). stones: the scatter (shared/terrain/stones.js).
 * Returns { group, update(camPos, camHeight), work(deadline), pending, near(x, z, r), big(...),
 *           moved(...), regrade(...), setLighting(rig), setQuality(q), dispose() }.
 */
export function createRocks({ field, stones, heightAt, skyUniforms, quality = 'full' }) {
  const { polar } = field;
  const wind = field.cfg.wind;
  const tones = (polar ? ['#6a463c', '#855b4b', '#a07a66', '#4f352f'] : ['#7c4a39', '#9a5e45', '#c08a67', '#5e3a30']).map((c) => new THREE.Color(c));
  const iceTones = ['#d3e6f0', '#a9c9dd', '#e9f3f7'].map((c) => new THREE.Color(c));
  const dustTone = new THREE.Color(polar ? '#c99a7c' : '#d99a6e');
  let Q = RANGE[quality] || RANGE.full;

  const boulders = [stoneGeometry(0, 9, 0.8), stoneGeometry(1, 9, 0.8)];
  const geos = [stoneGeometry(0, 3, 0.72), boulders[Q.detail], slabGeometry(4)];
  const U = { uRDust: { value: dustTone }, uRNight: { value: 0 } };
  function material(rig) {
    const m = new THREE.MeshToonMaterial({ color: '#ffffff', gradientMap: gradientMap(3) });
    m.defines = { FLAT_SHADED: '' };       // facets: the toon material has no flatShading switch of its own
    m.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vRW;')
        .replace('#include <project_vertex>', `#include <project_vertex>
          { vec4 rw = vec4(transformed, 1.0);
            #ifdef USE_INSTANCING
              rw = instanceMatrix * rw;
            #endif
            vRW = (modelMatrix * rw).xyz; }`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vRW; uniform vec3 uRDust; uniform float uRNight;')
        .replace('#include <color_fragment>', `#include <color_fragment>
          {
            // Dust settles on the faces that look up; ice blocks (bluer than red) stay clean.
            vec3 fn = normalize(cross(dFdx(vRW), dFdy(vRW)));
            float rocky = step(diffuseColor.b, diffuseColor.r);
            diffuseColor.rgb = mix(diffuseColor.rgb, uRDust, smoothstep(0.62, 0.78, fn.y) * 0.8 * rocky);
            // Under starlight a stone keeps its own tone: dark ones stay dark against the paler ground.
            float lum = dot(diffuseColor.rgb, vec3(0.3, 0.59, 0.11));
            diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.5, 0.63, 1.0) * clamp(0.62 + 1.9 * (lum - 0.42), 0.12, 1.3), uRNight * 0.82);
          }`);
      if (rig) rig.patch(sh, { kind: 'object', world: 'vRW' });
    };
    m.customProgramCacheKey = () => `adf-mars-rock-3-${rig ? 'lit' : 'plain'}`;
    return m;
  }
  let mat = material(null), litRig = null;
  const meshes = geos.map((g, i) => {
    const mesh = new THREE.InstancedMesh(g, mat, MAX[i]);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.setColorAt(0, new THREE.Color());
    mesh.count = 0; mesh.frustumCulled = false; mesh.name = ['stones', 'boulders', 'slabs'][i];
    return mesh;
  });
  const group = new THREE.Group();
  group.name = 'rocks';
  group.add(...meshes);

  // ---- scatter
  const tiles = TIERS.map(() => new Map());
  const hidden = TIERS.map(() => new Set());        // stones dug away or buried: tile key * 64 + index
  let clock = 0;
  const tkey = (tx, tz) => (tx + 32768) * 65536 + (tz + 32768);
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e3 = new THREE.Euler(), v3 = new THREE.Vector3(), s3 = new THREE.Vector3();
  function makeTile(T, tx, tz) {
    // Where the stones lie is the shared model's to say (shared/terrain/stones.js): the server's
    // route planner steers round the same boulders. Here they get what is this client's alone.
    const list = stones.scatter(T, tx, tz), key = tkey(tx, tz), gone = hidden[T];
    for (const r of list) r.hide = gone.has(key * 64 + r.id);
    // The instance matrices, once: redrawing is then a copy.
    const mats = new Float32Array(list.length * 16);
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      e3.set(r.tilt, r.rot, r.tilt * 0.5);
      m4.compose(v3.set(r.x, r.y - r.sy * r.sink, r.z), q.setFromEuler(e3), s3.set(r.sx, r.sy, r.sz));
      m4.toArray(mats, i * 16);
    }
    return { list, mats, used: 0, key };
  }
  function trim(T) {
    const m = tiles[T];
    if (m.size <= CAP[T]) return;
    const old = [...m.values()].sort((a, b) => a.used - b.used);
    for (let i = 0; i < old.length - Math.floor(CAP[T] * 0.8); i++) m.delete(old[i].key);
  }
  /** The tile, scattering it now if need be. */
  function tileOf(T, tx, tz) {
    const k = tkey(tx, tz), m = tiles[T];
    let t = m.get(k);
    if (!t) { t = makeTile(T, tx, tz); m.set(k, t); trim(T); }
    t.used = ++clock;
    return t;
  }

  // ---- instances
  const last = new THREE.Vector3(1e9, 0, 0);
  let dirty = true, lastLift = 0;
  // Tiles in range not scattered yet, nearest first: key = size * 2^40 + tile key, sorted by distance as a share of the range.
  let queue = [], qAt = 0;
  const qKey = [], qDist = [];
  const count = [0, 0, 0];
  function refresh(camPos, camHeight) {
    last.copy(camPos); dirty = false; lastLift = camHeight;
    qKey.length = 0; qDist.length = 0; qAt = 0;
    count[0] = count[1] = count[2] = 0;
    const lift = Math.max(0, camHeight), cap = Q.max;
    for (let T = 0; T < TIERS.length; T++) {
      const S = TIERS[T].size, R = Q.far[T], m = tiles[T];
      // Small stones are dropped sooner when the camera is low, and all are kept while their size on screen is worth it.
      const far = T === 0 ? Math.max(40, Math.min(R, 40 + lift * 2)) : R;
      const tx0 = Math.floor((camPos.x - R) / S), tx1 = Math.floor((camPos.x + R) / S);
      const tz0 = Math.floor((camPos.z - R) / S), tz1 = Math.floor((camPos.z + R) / S);
      for (let tz = tz0; tz <= tz1; tz++) for (let tx = tx0; tx <= tx1; tx++) {
        const cx = (tx + 0.5) * S - camPos.x, cz = (tz + 0.5) * S - camPos.z, c2 = cx * cx + cz * cz;
        if (c2 > (R + S * 0.75) ** 2) continue;
        const t = m.get(tkey(tx, tz));
        if (!t) { qKey.push(T * 1099511627776 + tkey(tx, tz)); qDist.push(Math.sqrt(c2) / R); continue; }
        t.used = ++clock;
        const list = t.list;
        for (let i = 0; i < list.length; i++) {
          const r = list[i];
          if (r.hide) continue;
          const k = r.kind;
          if (count[k] >= cap[k]) continue;
          const dx = r.x - camPos.x, dz = r.z - camPos.z, d = Math.sqrt(dx * dx + dz * dz);
          if (d > R || d > (T === 0 ? far + 260 * r.rad : 320 * r.rad + 60)) continue;
          const mesh = meshes[k], n = count[k]++;
          mesh.instanceMatrix.array.set(t.mats.subarray(i * 16, i * 16 + 16), n * 16);
          (r.col >= 4 ? iceTones[r.col - 4] : tones[r.col]).toArray(mesh.instanceColor.array, n * 3);
        }
      }
    }
    // Nearest first, as a share of each size's range: the big ones a long way off matter as much as the pebbles at hand.
    queue = qKey.length ? Array.from(qKey.keys()).sort((a, b) => qDist[a] - qDist[b]) : [];
    for (let k = 0; k < 3; k++) {
      const mesh = meshes[k];
      mesh.count = count[k];
      mesh.instanceMatrix.needsUpdate = true; mesh.instanceColor.needsUpdate = true;
      mesh.instanceMatrix.clearUpdateRanges(); mesh.instanceColor.clearUpdateRanges();
      mesh.instanceMatrix.addUpdateRange(0, count[k] * 16); mesh.instanceColor.addUpdateRange(0, count[k] * 3);
    }
  }

  function near(x, z, rad) {
    const out = [];
    for (let T = 0; T < TIERS.length; T++) {
      const S = TIERS[T].size, reach = rad + (T === 0 ? 1.2 : T === 1 ? 3 : 11);
      for (let tz = Math.floor((z - reach) / S); tz <= Math.floor((z + reach) / S); tz++)
        for (let tx = Math.floor((x - reach) / S); tx <= Math.floor((x + reach) / S); tx++)
          for (const r of tileOf(T, tx, tz).list) {
            // One sphere per stone: its mean half-width, centred where the mesh is.
            const cr = stoneRadius(r);
            if (!r.hide && Math.hypot(r.x - x, r.z - z) < rad + cr) out.push({ x: r.x, y: stoneCentreY(r), z: r.z, radius: cr });
          }
    }
    return out;
  }
  /** Stones of half a metre and up near a box, for the dust that banks up behind them. */
  function big(x0, z0, x1, z1, minRad, out = []) {
    out.length = 0;
    for (let T = 1; T < TIERS.length; T++) {
      const S = TIERS[T].size;
      for (let tz = Math.floor(z0 / S); tz <= Math.floor(z1 / S); tz++) for (let tx = Math.floor(x0 / S); tx <= Math.floor(x1 / S); tx++)
        for (const r of tileOf(T, tx, tz).list) if (!r.hide && r.rad >= minRad && r.x > x0 && r.x < x1 && r.z > z0 && r.z < z1) out.push(r);
    }
    return out;
  }

  return {
    group, meshes, wind,
    /** Redraws the instance lists when the camera has moved enough to matter. Cheap: no ground is sampled here. */
    update(camPos, camHeight, lazy = false) {
      const sun = skyUniforms?.uNight;
      if (sun) U.uRNight.value = sun.value;
      // lazy (a first view being built in many short steps): newly scattered tiles wait for the
      // list of missing ones to run out before everything is listed again.
      const stale = dirty && !(lazy && qAt < queue.length && last.x < 1e8);
      if (stale || last.distanceToSquared(camPos) > 16 || Math.abs(camHeight - lastLift) > 2 + 0.2 * lastLift) refresh(camPos, camHeight);
    },
    /** Scatters tiles the last redraw found missing, until the deadline. */
    work(deadline) {
      let made = 0;
      while (qAt < queue.length) {
        if (performance.now() > deadline) break;
        const key = qKey[queue[qAt++]], T = Math.floor(key / 1099511627776), k = key - T * 1099511627776;
        if (!tiles[T].has(k)) { tileOf(T, Math.floor(k / 65536) - 32768, (k % 65536) - 32768); made++; }
      }
      if (made) dirty = true;
    },
    get pending() { return queue.length - qAt; },
    /** Tiles not scattered yet within the nearest third of their size's range: the stones a first view shows. */
    get pendingNear() { return qAt < queue.length && qDist[queue[qAt]] < 0.3 ? 1 : 0; },
    near, big,
    /** Ground moved in this box: stones that sat on it are gone (in the scoop or under the pile). */
    moved(x0, z0, x1, z1) {
      for (let T = 0; T < 2; T++) {
        const S = TIERS[T].size;
        for (let tz = Math.floor(z0 / S); tz <= Math.floor(z1 / S); tz++) for (let tx = Math.floor(x0 / S); tx <= Math.floor(x1 / S); tx++) {
          const t = tiles[T].get(tkey(tx, tz));
          if (t) for (const r of t.list) if (!r.hide && r.x > x0 && r.x < x1 && r.z > z0 && r.z < z1 && Math.abs(heightAt(r.x, r.z) - r.y) > 0.04) { r.hide = true; hidden[T].add(t.key * 64 + r.id); dirty = true; }
        }
      }
    },
    /** The dug ground has been put back: so are the stones that were dug away or buried. */
    restore() {
      for (let T = 0; T < TIERS.length; T++) {
        if (!hidden[T].size) continue;
        hidden[T].clear();
        for (const t of tiles[T].values()) for (const r of t.list) r.hide = false;
      }
      dirty = true;
    },
    /** The ground was regraded in this box (pads): scatter it again. */
    regrade(x0, z0, x1, z1) {
      for (let T = 0; T < TIERS.length; T++) {
        const S = TIERS[T].size;
        for (const k of [...tiles[T].keys()]) { const tx = Math.floor(k / 65536) - 32768, tz = (k % 65536) - 32768; if (tx * S <= x1 && tx * S + S >= x0 && tz * S <= z1 && tz * S + S >= z0) tiles[T].delete(k); }
      }
      dirty = true;
    },
    setLighting(rig) {
      if (rig === litRig) return;
      litRig = rig;
      mat.dispose();
      mat = material(rig);
      for (const mesh of meshes) { mesh.material = mat; if (rig) mesh.layers.enable(CAST_LAYER); else mesh.layers.disable(CAST_LAYER); }
    },
    setQuality(name) {
      Q = RANGE[name] || RANGE.full;
      meshes[1].geometry = boulders[Q.detail];
      dirty = true;
    },
    get count() { return meshes.reduce((a, m) => a + m.count, 0); },
    dispose() { mat.dispose(); geos[0].dispose(); geos[2].dispose(); for (const g of boulders) g.dispose(); for (const m of meshes) m.dispose(); for (const t of tiles) t.clear(); },
  };
}
