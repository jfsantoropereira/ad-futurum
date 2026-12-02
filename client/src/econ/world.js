// The economy in the world: hairline outlines of the plots on the ground, a
// short post over each thing standing on a plot whose contents have been read,
// and what a tap on the ground lands on.
//
// Cost. Everything is one LineSegments mesh (one draw call), rebuilt only when
// the plots or what is known to stand on them change (a read every minute at
// most), never per frame. It casts and takes no shadow (adfSkip) and does not
// take part in the lighting rig's passes. A tap marches one ray to the ground,
// as the scene's own tap does.
import * as THREE from 'three';

const LIFT_M = 0.6;           // over the ground, so the line is not lost in it
const STEP_M = 8;             // the outline follows the ground at this spacing
const POST_M = 7;             // a thing's post
// Light ink by night, dark by day (the HUD's own theme, body.theme-light): a hairline is read against the ground.
const LIGHT = new THREE.Color('#f4efe6'), DARK = new THREE.Color('#1c1a17'), ACCENT = new THREE.Color('#ff7a45');

export function createEconWorld({ camera, el, terrain }) {
  const geometry = new THREE.BufferGeometry();
  const material = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9, depthWrite: false, fog: false, toneMapped: false });
  const lines = new THREE.LineSegments(geometry, material);
  lines.name = 'econ-plots';
  lines.frustumCulled = false; lines.matrixAutoUpdate = false; lines.raycast = () => {};
  lines.userData.adfSkip = true;
  lines.renderOrder = 2;
  lines.visible = false;
  // From far off the drawn ground is coarser than heightApprox and would swallow a line laid on it: the
  // lines are lifted by a share of the camera's height over the ground, worked out only when they are drawn.
  lines.onBeforeRender = (_r, _s, cam) => {
    const t = terrain();
    if (!t) return;
    const day = document.body.classList.contains('theme-light');
    if (day !== byDay) { byDay = day; rebuild(); }
    const lift = Math.min(12, Math.max(0, (cam.position.y - t.heightApprox(cam.position.x, cam.position.z)) * 0.012));
    if (Math.abs(lift - lines.position.y) > 0.05) { lines.position.y = lift; lines.updateMatrix(); lines.updateMatrixWorld(); }
  };
  let plots = [], things = [], mine = null, picked = null, byDay = false;

  function rebuild() {
    const t = terrain();
    if (!t) { lines.visible = false; return; }
    const pos = [], col = [], INK = byDay ? DARK : LIGHT;
    const y = (x, z) => t.heightApprox(x, z) + LIFT_M;
    const push = (a, b, c) => { pos.push(a[0], a[1], a[2], b[0], b[1], b[2]); col.push(c.r, c.g, c.b, c.r, c.g, c.b); };
    for (const p of plots) {
      const [x0, z0, x1, z1] = p.rect;
      const c = p.id === picked ? ACCENT : p.owner?.id === mine ? ACCENT.clone().lerp(INK, 0.35) : INK;
      const corners = [[x0, z0], [x1, z0], [x1, z1], [x0, z1], [x0, z0]];
      for (let i = 0; i < 4; i++) {
        const [ax, az] = corners[i], [bx, bz] = corners[i + 1], n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / STEP_M));
        for (let k = 0; k < n; k++) {
          const u = k / n, v = (k + 1) / n;
          const px = ax + (bx - ax) * u, pz = az + (bz - az) * u, qx = ax + (bx - ax) * v, qz = az + (bz - az) * v;
          push([px, y(px, pz), pz], [qx, y(qx, qz), qz], c);
        }
      }
    }
    for (const th of things) {
      const [x, z] = th.pos, g = t.heightApprox(x, z), c = th.id === picked ? ACCENT : INK;
      push([x, g, z], [x, g + POST_M, z], c);
      push([x - 1.2, g + POST_M, z], [x + 1.2, g + POST_M, z], c);
    }
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    lines.visible = pos.length > 0;
  }

  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2(), at = new THREE.Vector3(), v = new THREE.Vector3();
  /** The ground under a point of the screen (client pixels), or null. */
  function ground(clientX, clientY) {
    const t = terrain();
    if (!t) return null;
    const r = el.getBoundingClientRect();
    ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const o = ray.ray.origin, d = ray.ray.direction;
    for (let i = 0, s = 0; i < 200 && s < 40000; i++) {
      at.copy(o).addScaledVector(d, s);
      const above = at.y - t.heightApprox(at.x, at.z);
      if (above < 0.5) return [at.x, at.z];
      s += Math.max(2, above * 0.6);
    }
    return null;
  }
  /** A known thing's post under a point of the screen, within a thumb's width. */
  function postAt(clientX, clientY) {
    const t = terrain(), r = el.getBoundingClientRect();
    if (!t) return null;
    let best = null, bestD = 22;
    for (const th of things) {
      const g = t.heightApprox(th.pos[0], th.pos[1]);
      v.set(th.pos[0], g + POST_M * 0.6, th.pos[1]).project(camera);
      if (v.z > 1) continue;
      const d = Math.hypot((v.x + 1) / 2 * r.width + r.left - clientX, (1 - v.y) / 2 * r.height + r.top - clientY);
      if (d < bestD) { best = th; bestD = d; }
    }
    return best;
  }
  const plotAt = (x, z) => plots.find((p) => x >= p.rect[0] && x <= p.rect[2] && z >= p.rect[1] && z <= p.rect[3]) ?? null;

  return {
    object: lines,
    /** plots: land parcels of kind plot; mineId: the signed-in player's ID. */
    setPlots(next, mineId) { plots = next; mine = mineId; rebuild(); },
    /** things: [{ id, pos }] known to stand on plots. */
    setThings(next) { things = next; rebuild(); },
    pick(id) { if (picked !== id) { picked = id; rebuild(); } },
    rebuild, ground, postAt, plotAt,
    get plots() { return plots; },
    dispose() { geometry.dispose(); material.dispose(); },
  };
}
