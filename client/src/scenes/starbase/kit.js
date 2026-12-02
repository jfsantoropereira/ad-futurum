// Small building kit for the Starbase scene: map frame helpers, merged
// vertex-coloured geometry, floor layers and night-light material tags.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { toon } from '../../gfx/toon.js';

// Map frame is x east, n north (metres, as in layout.js). The scene frame
// is +X east, +Y up, +Z south, the same as the Mars sites.
export const V = (x, n, h = 0) => new THREE.Vector3(x, h, -n);

export function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function lit(color, { flood = 0, ...opts } = {}) {
  const material = toon(color, { gradientMap: null, ...opts });
  if (flood) material.userData.starbaseFlood = flood;
  return material;
}

// ---- merged geometry -------------------------------------------------
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _c = new THREE.Color();
const UNIT_BOX = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
UNIT_BOX.deleteAttribute('uv');
const X = new THREE.Vector3(1, 0, 0);

export function paint(geo, color) {
  const n = geo.attributes.position.count, a = new Float32Array(n * 3);
  _c.set(color);
  for (let i = 0; i < n; i++) { a[i * 3] = _c.r; a[i * 3 + 1] = _c.g; a[i * 3 + 2] = _c.b; }
  geo.setAttribute('color', new THREE.BufferAttribute(a, 3));
  return geo;
}

/** Collects coloured pieces and merges them into one draw call. */
export class Batch {
  constructor() { this.parts = []; }
  add(geo, color, matrix) {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    if (matrix) g.applyMatrix4(matrix);
    if (g.attributes.uv) g.deleteAttribute('uv');
    if (color != null) paint(g, color);
    this.parts.push(g);
    return this;
  }
  /** Box standing on height y0, centred on (x, z) in the batch's own frame. */
  box(w, h, d, x, y0, z, color, rotY = 0) {
    _m.makeRotationY(rotY).scale(_s.set(w, h, d)).setPosition(x, y0 + h / 2, z);
    return this.add(UNIT_BOX, color, _m);
  }
  cyl(rTop, rBot, h, x, y0, z, color, seg = 16, open = false) {
    _m.makeTranslation(x, y0 + h / 2, z);
    return this.add(new THREE.CylinderGeometry(rTop, rBot, h, seg, 1, open), color, _m);
  }
  /** Square bar from a to b. */
  beam(a, b, t, color, tz = t) {
    const d = new THREE.Vector3().subVectors(b, a), len = d.length();
    _q.setFromUnitVectors(X, d.normalize());
    _m.compose(new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5), _q, _s.set(len, t, tz));
    return this.add(UNIT_BOX, color, _m);
  }
  merge(other, matrix) { for (const g of other.parts) { const c = g.clone(); if (matrix) c.applyMatrix4(matrix); this.parts.push(c); } return this; }
  geometry() { return mergeGeometries(this.parts, false); }
  mesh(material) { return new THREE.Mesh(this.geometry(), material); }
}

/** Places a batch frame on the map: local +X points along `heading` (radians from east, towards north). */
export function place(x, n, heading = 0, h = 0) {
  return new THREE.Matrix4().makeRotationY(heading).setPosition(x, h, -n);
}

// ---- ground layers ---------------------------------------------------
// The ground is flat and the camera never goes below it, so ground pieces
// are drawn first, in a fixed order, without the depth buffer. That removes
// all flicker between stacked flat layers far from the camera.
export function layer(mesh, order) {
  mesh.renderOrder = -200 + order;
  mesh.material.depthTest = false; mesh.material.depthWrite = false;
  mesh.frustumCulled = false; mesh.raycast = () => {};
  return mesh;
}

/** Flat polygons (map frame, [x0, n0, x1, n1, ...] each) as one mesh lying on the ground. */
export function flatPolys(polys, material) {
  const geos = [];
  for (const p of polys) {
    const pts = []; for (let i = 0; i < p.length; i += 2) pts.push(new THREE.Vector2(p[i], p[i + 1]));
    if (pts.length < 3) continue;
    geos.push(new THREE.ShapeGeometry(new THREE.Shape(pts)));
  }
  const g = mergeGeometries(geos, false); g.rotateX(-Math.PI / 2); g.deleteAttribute('uv');
  return new THREE.Mesh(g, material);
}

/** A line of the map frame as a flat ribbon `width` metres wide. */
export function ribbonGeometry(line, width) {
  const n = line.length / 2, pos = new Float32Array(n * 6), idx = [];
  for (let i = 0; i < n; i++) {
    const x = line[i * 2], y = line[i * 2 + 1];
    const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
    let dx = line[b * 2] - line[a * 2], dy = line[b * 2 + 1] - line[a * 2 + 1]; const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l;
    pos.set([x - dy * width / 2, 0, -(y + dx * width / 2), x + dy * width / 2, 0, -(y - dx * width / 2)], i * 6);
    if (i < n - 1) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const nor = new Float32Array(n * 6); for (let i = 0; i < n * 2; i++) nor[i * 3 + 1] = 1;
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setIndex(idx);
  return g;
}
