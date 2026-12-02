// Markers over the places of a base that have a view of their own: a thin lit
// mast with a lamp at its head, standing where the place is, tall enough to
// show over the horizon from the town. The world's own way of saying "there is
// something there": a tap on one flies to the place (index.js). Nothing is
// written on them; the HUD's one action names the next place.
//
// One small mesh for all of them, turned to the camera each frame and kept at
// least a pixel or two wide however far off it stands. A marker is put out
// while the camera is at its place.
import * as THREE from 'three';

const MAST_M = 64;              // how high the lamp stands over the place
const NEAR_M = 260, FULL_M = 520;   // out while the camera is this near; full height from this far
const MAX = 8, VERTS = 12;

export function createMarkers() {
  const pos = new Float32Array(MAX * VERTS * 3);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
  const plain = new THREE.MeshBasicMaterial({ color: '#ff7a45', toneMapped: false, side: THREE.DoubleSide, depthWrite: false });
  const mesh = new THREE.Mesh(geometry, plain);
  mesh.name = 'place-markers';
  mesh.frustumCulled = false; mesh.matrixAutoUpdate = false; mesh.raycast = () => {};
  mesh.userData.adfSkip = true;         // (not a shadow caster, not outlined)
  mesh.renderOrder = 3;
  mesh.visible = false;
  let list = [], shown = [];
  const right = new THREE.Vector3(), a = new THREE.Vector3(), b = new THREE.Vector3();
  return {
    mesh,
    /** places: [{ name, x, y, z }] (y: the ground there). */
    set(places) { list = places.slice(0, MAX); },
    setLighting(rig) { mesh.material = rig ? rig.lit(plain, 'unlit') : plain; },
    /** current: the place on show (its marker is out). height: the view's height in CSS pixels. t: seconds, for the lamp's slow beat. */
    update(camera, current, height, t) {
      shown = [];
      right.setFromMatrixColumn(camera.matrixWorld, 0);
      right.y = 0; right.normalize();
      const perPx = 2 * Math.tan(camera.fov * Math.PI / 360) / Math.max(1, height);
      let n = 0;
      for (const p of list) {
        if (p.name === current) continue;
        const d = Math.hypot(p.x - camera.position.x, p.z - camera.position.z), k = THREE.MathUtils.smoothstep(d, NEAR_M, FULL_M);
        if (k <= 0) continue;
        const m = perPx * Math.hypot(d, camera.position.y - p.y), top = p.y + 2 + MAST_M * k;
        const w = Math.max(0.16, 0.7 * m), s = Math.max(2.0, 5.5 * m) * (1 + 0.1 * Math.sin(t * 2.2 + p.x));
        // the mast: a strip facing the camera
        for (const [u, y] of [[-w, p.y + 1], [w, p.y + 1], [w, top], [-w, p.y + 1], [w, top], [-w, top]]) { pos[n++] = p.x + right.x * u; pos[n++] = y; pos[n++] = p.z + right.z * u; }
        // the lamp: a diamond, two triangles
        for (const [u, y] of [[-s, top], [s, top], [0, top + s], [-s, top], [0, top - s], [s, top]]) { pos[n++] = p.x + right.x * u; pos[n++] = y; pos[n++] = p.z + right.z * u; }
        shown.push({ name: p.name, x: p.x, z: p.z, y0: p.y + 1, y1: top + s });
      }
      mesh.visible = n > 0;
      if (!n) return;
      geometry.setDrawRange(0, n / 3);
      geometry.attributes.position.needsUpdate = true;
    },
    /** The marker under a point of the screen (x, y in CSS pixels from the view's top left; w, h its size), or null. */
    pick(x, y, w, h, camera, reach = 24) {
      let best = null, bestD = reach;
      for (const m of shown) {
        a.set(m.x, m.y0, m.z).project(camera); b.set(m.x, m.y1, m.z).project(camera);
        if (a.z > 1 || b.z > 1) continue;
        const ax = (a.x + 1) / 2 * w, ay = (1 - a.y) / 2 * h, bx = (b.x + 1) / 2 * w, by = (1 - b.y) / 2 * h;
        const ux = bx - ax, uy = by - ay, f = Math.min(1, Math.max(0, ((x - ax) * ux + (y - ay) * uy) / (ux * ux + uy * uy || 1)));
        const d = Math.hypot(x - ax - ux * f, y - ay - uy * f);
        if (d < bestD) { best = m.name; bestD = d; }
      }
      return best;
    },
    get shown() { return shown; },
    dispose() { geometry.dispose(); plain.dispose(); },
  };
}
