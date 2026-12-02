#!/usr/bin/env node
// Checks the level of detail without a browser: runs the terrain's own patch
// selection, then works out every drawn vertex the way the vertex shader does
// (same atlas texels, same morph, same slide of odd vertices onto even ones).
//
//   node tools/mars/lod.mjs [jezero|korolev|both] [--quality full|phone] [--only cracks,zoom,orbit,late,contact] [--base]
//
// cracks   every edge shared by two drawn patches: each vertex of one must be a
//          vertex of the other, at the same height. Counts vertices with no
//          partner (T-junctions) and the largest height difference.
// zoom     the reviewer's sweep: camera pulled back from 90 m to 770 m in 8 m
//          steps, looking at a landmark. Largest change of the drawn surface at
//          fixed points between adjacent frames, and the cracks check each frame.
// orbit    the same measure while the camera circles the landmark, 0.45 deg a frame.
// late     the zoom again, in from 770 m at 4% a frame, with building held to its
//          real per-frame allowance: patches arrive late, and the picture must
//          still never jump (the lag takes it up).
// contact  heightAt() against the drawn surface within 12 m of a vehicle.
import { readFile } from 'node:fs/promises';
import * as THREE from 'three';

const root = new URL('../../', import.meta.url);
globalThis.fetch = async (path) => { try { return new Response(await readFile(new URL(`client/public${path}`, root))); } catch { return new Response(null, { status: 404 }); } };
const { createTerrain } = await import('../../client/src/scenes/mars/terrain.js');

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const which = args[0] && !args[0].startsWith('--') ? args[0] : 'both';
const only = opt('only', 'cracks,zoom,orbit,late,contact').split(',');
const quality = opt('quality', 'phone');
const S = 35, PER_ROW = 29;

// The atlas, as the renderer would hold it.
const atlas = new Map();
const renderer = {
  copyTextureToTexture(src, dst, region, pos) {
    const d = src.image.data;
    if (!region) { atlas.set((pos.x / S) + (pos.y / S) * PER_ROW, d.slice()); return; }
    const sx = Math.floor(pos.x / S), sy = Math.floor(pos.y / S), a = atlas.get(sx + sy * PER_ROW);
    for (let j = region.min.y; j < region.max.y; j++) for (let i = region.min.x; i < region.max.x; i++) { const o = (j * S + i) * 4; a[o] = d[o]; a[o + 1] = d[o + 1]; a[o + 2] = d[o + 2]; a[o + 3] = d[o + 3]; }
  },
};
const cam = new THREE.PerspectiveCamera(72, 0.462, 0.3, 400000);
let seed = 713020;
const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);

/** What is drawn this frame: one entry per instance, with the shader's uniforms. */
function drawn(t) {
  const mesh = t.group.getObjectByName('terrain'), g = mesh.geometry, u = mesh.material.uniforms || null;
  const U = t._uniforms;
  const eye = U.uEye.value, foc = U.uFocus.value, lod = U.uLod.value;
  const list = [];
  for (let i = 0; i < g.instanceCount; i++) {
    const [x0, z0, cell, slot] = g.attributes.iNode.array.subarray(i * 4, i * 4 + 4);
    const [ox, oz, half, par] = g.attributes.iSub.array.subarray(i * 4, i * 4 + 4);   // half: the fold, 1 (a quarter of the patch) or 0.5 (a sixteenth)
    list.push({ x0, z0, cell, slot, ox, oz, n: Math.round(16 * half), par, tex: atlas.get(slot), cache: new Map() });
  }
  const dist = (x, z) => Math.min(Math.hypot(x - eye.x, z - eye.y, eye.z) + eye.w, Math.max(0, Math.hypot(x - foc.x, z - foc.y) - foc.z) + foc.w);
  /** The vertex at grid index (gi, gj) of the patch's own grid: [x, y, z]. */
  function vert(p, gi, gj) {
    const key = gi * 64 + gj;
    let v = p.cache.get(key);
    if (v) return v;
    const ti = gi - (gi & 1), tj = gj - (gj & 1);
    const xF = p.x0 + gi * p.cell, zF = p.z0 + gj * p.cell, xT = p.x0 + ti * p.cell, zT = p.z0 + tj * p.cell;
    const R = lod.x * p.cell, mo = (x, z) => Math.min(1, Math.max(0, (dist(x, z) - lod.y * R) / ((lod.z - lod.y) * R))) * p.par;
    const mT = mo(xT, zT), k = gi === ti && gj === tj ? 1 : mo(xF, zF);
    const hF = p.tex[((gj + 1) * S + gi + 1) * 4], rT = p.tex[((tj + 1) * S + ti + 1) * 4], gT = p.tex[((tj + 1) * S + ti + 1) * 4 + 1];
    // float32, as the shader works: mix(a, b, t) = a * (1 - t) + b * t
    const f = Math.fround, mix = (a, b, t) => f(f(a * f(1 - t)) + f(b * t));
    v = [xF * (1 - k) + xT * k, mix(hF, mix(rT, gT, f(mT)), f(k)), zF * (1 - k) + zT * k, k];
    p.cache.set(key, v);
    return v;
  }
  const inside = (p, x, z) => x >= p.x0 + p.ox * p.cell && x <= p.x0 + (p.ox + p.n) * p.cell && z >= p.z0 + p.oz * p.cell && z <= p.z0 + (p.oz + p.n) * p.cell;
  /** Height of the drawn surface at (x, z), or NaN where nothing is drawn. */
  function surface(x, z) {
    for (const p of list) {
      if (!inside(p, x, z)) continue;
      // Odd vertices move inside their own 2 x 2 block: the point stays in the block it started in.
      const bi = Math.min(p.ox + p.n - 2, Math.max(p.ox, Math.floor((x - p.x0) / p.cell / 2) * 2)), bj = Math.min(p.oz + p.n - 2, Math.max(p.oz, Math.floor((z - p.z0) / p.cell / 2) * 2));
      for (let cj = 0; cj < 2; cj++) for (let ci = 0; ci < 2; ci++) {
        const a = vert(p, bi + ci, bj + cj), b = vert(p, bi + ci + 1, bj + cj), c = vert(p, bi + ci, bj + cj + 1), d = vert(p, bi + ci + 1, bj + cj + 1);
        for (const [q, r, s] of [[a, c, b], [b, c, d]]) {
          const det = (r[2] - s[2]) * (q[0] - s[0]) + (s[0] - r[0]) * (q[2] - s[2]);
          if (Math.abs(det) < 1e-12) continue;
          const l1 = ((r[2] - s[2]) * (x - s[0]) + (s[0] - r[0]) * (z - s[2])) / det, l2 = ((s[2] - q[2]) * (x - s[0]) + (q[0] - s[0]) * (z - s[2])) / det, l3 = 1 - l1 - l2;
          if (l1 >= -1e-9 && l2 >= -1e-9 && l3 >= -1e-9) return l1 * q[1] + l2 * r[1] + l3 * s[1];
        }
      }
    }
    return NaN;
  }
  /** Every shared edge: vertices of one patch with no partner on the other, and the largest height difference. */
  function cracks() {
    let lone = 0, worst = 0, edges = 0, checked = 0, where = null;
    const rim = (p) => {
      if (p.rim) return p.rim;
      const m = new Map();
      for (let k = 0; k <= p.n; k++) for (const [gi, gj] of [[p.ox + k, p.oz], [p.ox + k, p.oz + p.n], [p.ox, p.oz + k], [p.ox + p.n, p.oz + k]]) { const v = vert(p, gi, gj); m.set(v[0] + ',' + v[2], v); }
      return (p.rim = m);
    };
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      const ax0 = a.x0 + a.ox * a.cell, ax1 = ax0 + a.n * a.cell, az0 = a.z0 + a.oz * a.cell, az1 = az0 + a.n * a.cell;
      const bx0 = b.x0 + b.ox * b.cell, bx1 = bx0 + b.n * b.cell, bz0 = b.z0 + b.oz * b.cell, bz1 = bz0 + b.n * b.cell;
      const touchX = (ax1 === bx0 || bx1 === ax0) && Math.min(az1, bz1) > Math.max(az0, bz0);
      const touchZ = (az1 === bz0 || bz1 === az0) && Math.min(ax1, bx1) > Math.max(ax0, bx0);
      if (!touchX && !touchZ) continue;
      edges++;
      const lo = touchX ? Math.max(az0, bz0) : Math.max(ax0, bx0), hi = touchX ? Math.min(az1, bz1) : Math.min(ax1, bx1);
      const line = touchX ? (ax1 === bx0 ? ax1 : ax0) : (az1 === bz0 ? az1 : az0);
      const ra = rim(a), rb = rim(b);
      for (const [from, to] of [[ra, rb], [rb, ra]]) for (const [k, v] of from) {
        if ((touchX ? v[0] : v[2]) !== line) continue;
        const along = touchX ? v[2] : v[0];
        if (along < lo || along > hi) continue;
        checked++;
        const w = to.get(k);
        if (!w) { lone++; where = where || { x: v[0], z: v[2], cells: [a.cell, b.cell] }; continue; }
        const d = Math.abs(w[1] - v[1]);
        if (d > worst) { worst = d; where = { x: v[0], z: v[2], cells: [a.cell, b.cell], d }; }
      }
    }
    return { edges, checked, lone, worst, where };
  }
  return { list, surface, cracks, lag: eye.w };
}
function settle(t, focus = null) {
  for (let f = 0; f < 400; f++) { t.update(cam.position, 0, cam, focus, 1e9); if (f > 0 && !t.stats.pending) return; }
  console.log('  did not settle', t.stats);
}
// --base: the same checks looking at the base instead of a landmark: the middle of its avenue, and for
// the contact check a floor's edge, a road and a shield ring (worked ground, which is in the mesh at every
// level it is wide enough for).
const onBase = args.includes('--base');
const spot = (site, t) => {
  const road = onBase && t.model.layout?.works.find((w) => w.t === 'road');
  if (road) { const p = road.pts[road.pts.length >> 1]; return [p[0], p[1]]; }
  return site === 'jezero' ? [-1215, -905] : [1300, -1114.5];
};

for (const site of which === 'both' ? ['jezero', 'korolev'] : [which]) {
  atlas.clear();
  const t = await createTerrain(site, { renderer, camera: cam, quality });
  const [tx, tz] = spot(site, t), ty = t.heightAt(tx, tz) + 6;
  const points = Array.from({ length: 2400 }, () => [tx + (rnd() - 0.5) * 240, tz + (rnd() - 0.5) * 240]);
  const place = (d, yaw = 2.618) => {
    const x = tx + Math.sin(yaw) * d, z = tz - Math.cos(yaw) * d;
    cam.position.set(x, t.heightApprox(x, z) + Math.min(1.3 + d * 0.038, 80), z);
    cam.lookAt(tx, ty, tz);
  };
  /** Largest change of the drawn surface at the fixed points from one frame to the next. */
  function sweep(name, frames, step) {
    let prev = null, worst = 0, at = null, lone = 0, gap = 0, checked = 0, holes = 0, lagMax = 0, n = 0, sum = 0;
    for (let f = 0; f < frames; f++) {
      const info = step(f);
      const d = drawn(t), h = points.map(([x, z]) => d.surface(x, z));
      holes += h.filter((v) => v !== v).length;
      if (prev) for (let i = 0; i < h.length; i++) { const e = Math.abs(h[i] - prev[i]); if (e === e) { sum += e; n++; if (e > worst) { worst = e; at = { frame: f, x: +points[i][0].toFixed(1), z: +points[i][1].toFixed(1), ...info }; } } }
      prev = h;
      const c = d.cracks();
      lone += c.lone; gap = Math.max(gap, c.worst); checked += c.checked; lagMax = Math.max(lagMax, d.lag);
    }
    console.log(`${site} ${name}: ${frames} frames, largest surface change between adjacent frames ${worst.toFixed(3)} m (mean ${(sum / Math.max(1, n)).toFixed(4)} m) at`, JSON.stringify(at),
      `| shared-edge vertices checked ${checked}, without a partner ${lone}, largest height difference ${gap.toExponential(2)} m | points with no ground ${holes} | largest lag ${lagMax.toFixed(1)} m`);
  }

  if (only.includes('cracks')) {
    for (const [name, d, yaw] of [['near', 60, 2.6], ['mid', 540, 2.6], ['far', 2500, 1.1], ['high', 3800, 4.0]]) {
      place(d, yaw);
      if (name === 'high') { cam.position.y += 2500; cam.lookAt(tx, ty, tz); }
      settle(t);
      const d0 = drawn(t), c = d0.cracks();
      console.log(`${site} cracks ${name}: ${d0.list.length} instances (${d0.list.filter((p) => p.n === 8).length} of them sixteenths, ${t.stats.tris} triangles), ${c.edges} shared edges, ${c.checked} vertices checked, without a partner ${c.lone}, largest height difference ${c.worst.toExponential(2)} m`, c.lone || c.worst > 1e-6 ? JSON.stringify(c.where) : '', `kept ${t.stats.kept}`);
    }
  }
  if (only.includes('zoom')) sweep('zoom 90 to 770 m in 8 m steps', 86, (f) => { const d = 90 + f * 8; place(d); settle(t); return { d }; });
  if (only.includes('orbit')) sweep('orbit at 300 m, 0.45 deg a frame', 240, (f) => { const yaw = 2.618 + f * 0.45 * Math.PI / 180; place(300, yaw); settle(t); return { yaw: +(yaw * 57.3).toFixed(1) }; });
  if (only.includes('late')) {
    // Building held to its allowance, 30 frames a second: nothing waits for patches.
    place(770); settle(t);
    let d = 770;
    sweep(`zoom in 770 to 60 m at 4% a frame, building limited to the frame allowance`, 150, (f) => { if (d > 60) d *= 0.96; place(d); t.update(cam.position, 1 / 30, cam, null); return { d: +d.toFixed(0), pending: t.stats.pending, lag: +t.stats.lag.toFixed(1) }; });
  }
  if (only.includes('contact')) {
    // The reviewer's butte ledge (Jezero) and the ice cliff (Korolev): a vehicle stands there, the camera 32 m up.
    const W = t.model.layout?.works || [], first = (f) => W.find(f);
    const spots = onBase ? [[...first((w) => w.kind === 'floor').poly[0], 'floor corner'], [...first((w) => w.t === 'road' && w.kind === 'road').pts[1].slice(0, 2), 'road'], [...first((w) => w.t === 'ring').c, 'shield ring'], [...first((w) => w.t === 'heap').cones[0].slice(0, 2), 'heap']]
      : site === 'jezero' ? [[-1245, -993, 'butte ledge'], [0, 0, 'origin'], [-1595, -1194, 'crater country']] : [[1300, -1118, 'ice cliff'], [0, 0, 'origin'], [1911, -617, 'crater floor']];
    for (const [x, z, name] of spots) {
      const y = t.heightAt(x, z), focus = new THREE.Vector3(x, y + 1, z);
      cam.position.set(x, y + 32, z + 4); cam.lookAt(x, y, z);
      settle(t, focus);
      const d0 = drawn(t);
      let worst = 0, far = 0, n = 0;
      for (let k = 0; k < 4000; k++) {
        const sx = x + (rnd() - 0.5) * 24, sz = z + (rnd() - 0.5) * 24, e = Math.abs(d0.surface(sx, sz) - t.heightAt(sx, sz));
        if (e === e) { n++; if (e > worst) worst = e; }
      }
      for (let k = 0; k < 4000; k++) {
        const a = rnd() * 6.283, r = 17 + rnd() * 23, sx = x + Math.cos(a) * r, sz = z + Math.sin(a) * r, e = Math.abs(d0.surface(sx, sz) - t.heightAt(sx, sz));
        if (e === e && e > far) far = e;
      }
      console.log(`${site} contact ${name} (${x}, ${z}): heightAt against the drawn surface, ${n} points within 12 m: largest difference ${worst.toExponential(2)} m; 17 to 40 m out, where the ground has begun to morph: ${far.toFixed(3)} m`);
    }
  }
  t.dispose();
}
