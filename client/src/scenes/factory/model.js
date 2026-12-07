// The design on the stand, able to move between its two states: stowed (as
// it ships) and deployed (as it works on Mars). Every part slides and turns
// from one pose to the other; a packed fabric part shrinks away while the
// deployed shell grows out of it, so a dome visibly inflates out of its bag.
//
//   anim     hop and head-shake for LOAD (index.js)
//   holder   tilt and height above the stand for the current state
//   frame    the design frame, offset so the state's bounding box is centred
//
// Cost: every part is repainted with one of a few shared materials (its own
// colour moves into the vertices), so any number of colours costs the same
// few shaders, and once the design stops moving its meshes are merged into
// one draw per material (bake). Dense designs are built with fewer segments.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { expandParts } from '@shared/design.js';
import { toon, glow, PALETTE } from '../../gfx/toon.js';
import { buildDesignObject, disposeDesignObject } from '../../design/buildMesh.js';

/** Triangles the stand may draw for one design (the rest of the hall is ~20k). */
export const STAND_TRIS = 160000;

const D2R = Math.PI / 180;
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const clamp01 = (t) => Math.max(0, Math.min(1, t));
const v3 = (a) => new THREE.Vector3(a[0], a[1], a[2]);

/** How an item is stood up for packing (docs/API.md, ship manifest). */
export const TILT = {
  none: new THREE.Quaternion(),
  z: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2),
  x: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2),
};
/** Which size axis ends up vertical under each tilt. */
export const UP_AXIS = { none: 1, z: 0, x: 2 };

/** Bounding box and hull of a state, as the server measures them. */
export function stateBox(stats, state) {
  const s = (state === 'stowed' && stats?.states?.stowed) || (state === 'deployed' && stats?.states?.deployed) || stats;
  const b = s?.bbox;
  if (!b) return null;
  return { min: v3(b.min), max: v3(b.max), size: v3(b.size), centre: v3(b.min).add(v3(b.max)).multiplyScalar(0.5), hull: s.hull || null };
}

const SHARED = new Map();
/** The few materials every design on the stand is drawn with. */
function sharedMaterial(kind, side, steps, opacity) {
  const key = `${kind}|${side}|${steps}|${opacity}`;
  let m = SHARED.get(key);
  if (!m) {
    if (kind === 'toon') m = toon('#ffffff', { steps, side, vertexColors: true });
    else if (kind === 'glow') m = glow('#ffffff', { side, vertexColors: true });
    else m = new THREE.LineBasicMaterial({ color: kind === 'ink' ? PALETTE.ink : PALETTE.paper, transparent: true, opacity });
    SHARED.set(key, m);
  }
  return m;
}

function countTris(root) {
  let n = 0;
  root.traverse((o) => { if (o.isMesh && o.geometry) n += (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3; });
  return n;
}

/** Colour into the vertices, material from the shared few. */
function repaint(root) {
  const painted = new Map();
  root.traverse((o) => {
    const m = o.material; if (!m || Array.isArray(m)) return;
    if (o.isLineSegments || o.isLine) {
      const dark = m.color.r + m.color.g + m.color.b < 0.6;
      o.material = sharedMaterial(dark ? 'ink' : 'paper', 0, 0, Math.round(m.opacity * 100) / 100);
      return;
    }
    if (!o.isMesh || (!m.isMeshToonMaterial && !m.isMeshBasicMaterial)) return;
    let g = o.geometry;
    const hex = m.color.getHexString() + (g.attributes.color ? '+v' : '');
    if (painted.has(g) && painted.get(g) !== hex) { g = o.geometry = g.clone(); }
    if (!painted.has(g)) {
      const n = g.attributes.position.count, old = g.attributes.color, arr = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        arr[i * 3] = m.color.r * (old ? old.getX(i) : 1);
        arr[i * 3 + 1] = m.color.g * (old ? old.getY(i) : 1);
        arr[i * 3 + 2] = m.color.b * (old ? old.getZ(i) : 1);
      }
      g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
      painted.set(g, hex);
    }
    const steps = m.gradientMap ? m.gradientMap.image.width : 4;
    o.material = sharedMaterial(m.isMeshToonMaterial ? 'toon' : 'glow', m.side, steps, 1);
  });
}

/**
 * createModel(rec, { seams }) builds the design for the stand. Detail drops
 * on its own when the full build would pass STAND_TRIS.
 */
export function createModel(rec, opt = {}) {
  const { design, stats } = rec;
  let detail = 1;
  let dep = buildDesignObject(design, { seams: opt.seams });
  const full = countTris(dep.group);
  if (full > STAND_TRIS) {
    // round parts dominate dense designs; their triangles scale with segments squared
    disposeDesignObject(dep.group);
    detail = Math.max(0.2, Math.sqrt(STAND_TRIS / full));
    dep = buildDesignObject(design, { seams: opt.seams, detail, edges: false });
  }
  const frame = dep.group;
  const holder = new THREE.Group();
  const anim = new THREE.Group();
  holder.add(frame); anim.add(holder);

  const deployed = stateBox(stats, 'deployed');
  const hasStates = !!stats?.states?.stowed && Array.isArray(design.parts) && design.parts.some((p) => p?.stowed);
  const stowed = hasStates ? stateBox(stats, 'stowed') : deployed;

  // per part: deployed pose, stowed pose; packed fabric gets its folded box
  const poses = [];
  let folds = null;
  if (hasStates) {
    const sp = expandParts(design, 'stowed');
    const packed = dep.parts.map((p) => !!design.parts[p.index]?.stowed?.size);
    let sto = null;
    if (packed.some(Boolean)) sto = buildDesignObject(design, { state: 'stowed', detail });
    folds = [];
    dep.nodes.forEach((node, i) => {
      const s = sp[i];
      const pose = { node, pd: node.position.clone(), qd: node.quaternion.clone(), ps: v3(s.pos), qs: new THREE.Quaternion().setFromEuler(new THREE.Euler(s.rot[0] * D2R, s.rot[1] * D2R, s.rot[2] * D2R, 'XYZ')), sd: node.scale.clone() };
      // stagger: what is far out in the deployed state moves last
      pose.delay = Math.min(0.35, pose.pd.distanceTo(deployed?.centre || pose.pd) / Math.max(1, deployed?.size.length() || 1) * 0.5);
      if (packed[i] && sto) {
        const box = sto.nodes[i];
        frame.add(box);
        const size = s.size || [1, 1, 1];
        pose.packed = { box, bottom: pose.ps.clone().add(new THREE.Vector3(0, -size[1] / 2, 0)) };
        folds.push(box);
      }
      poses.push(pose);
    });
    if (sto) for (const n of sto.nodes) if (!folds.includes(n)) disposeDesignObject(n);
  }

  repaint(frame);

  // ---- bake: one merged mesh per material while nothing moves. The merged
  // copy lives in the design frame, so tilt and lift still move it; any part
  // motion (setMorph) puts the separate parts back first.
  let baked = null, hidden = [];
  const tmp = new THREE.Matrix4();
  function bake(castLayer) {
    if (baked) return;
    frame.updateMatrixWorld(true);
    const inv = frame.matrixWorld.clone().invert();
    const groups = new Map();
    frame.traverse((o) => {
      if (!(o.isMesh || o.isLineSegments) || !o.geometry?.attributes?.position || o.userData.adfSkip) return;
      for (let p = o; p && p !== frame; p = p.parent) if (!p.visible) return;
      const key = o.material;
      if (!groups.has(key)) groups.set(key, { list: [], line: !!o.isLineSegments, cast: false });
      const gr = groups.get(key);
      const g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
      for (const k of Object.keys(g.attributes)) if (gr.line ? k !== 'position' : !['position', 'normal', 'color'].includes(k)) g.deleteAttribute(k);
      g.morphAttributes = {};
      g.applyMatrix4(tmp.multiplyMatrices(inv, o.matrixWorld));
      gr.list.push(g);
      hidden.push(o);
      if (castLayer != null && o.layers.isEnabled(castLayer)) gr.cast = true;
    });
    baked = new THREE.Group();
    for (const [mat, gr] of groups) {
      const keys = (g) => Object.keys(g.attributes).sort().join();
      const want = keys(gr.list[0]);
      const same = gr.list.filter((g) => keys(g) === want);
      const merged = same.length ? mergeGeometries(same, false) : null;
      gr.list.forEach((g) => g.dispose());
      if (!merged) continue;
      merged.computeBoundingSphere();
      const o = gr.line ? new THREE.LineSegments(merged, mat) : new THREE.Mesh(merged, mat);
      if (gr.line) o.raycast = () => {};
      if (gr.cast) o.layers.enable(castLayer);
      baked.add(o);
    }
    for (const o of hidden) o.visible = false;
    frame.add(baked);
  }
  function unbake() {
    if (!baked) return;
    baked.removeFromParent();
    baked.traverse((o) => o.geometry?.dispose());
    baked = null;
    for (const o of hidden) o.visible = true;
    hidden = [];
  }

  let m = 1;
  /** 0 = stowed, 1 = deployed. */
  function setMorph(v) {
    if (baked && clamp01(v) === m) return;
    m = clamp01(v);
    if (!hasStates) return;
    unbake();
    for (const p of poses) {
      const t = ease(clamp01(m * (1 + p.delay) - p.delay));
      if (p.packed) {
        // the bag empties in the first half while the shell fills out
        const g = ease(clamp01(m / 0.92));
        p.node.position.lerpVectors(p.packed.bottom, p.pd, g);
        p.node.quaternion.copy(p.qd);
        p.node.scale.copy(p.sd).multiplyScalar(Math.max(0.001, g));
        p.node.visible = g > 0.002;
        const b = 1 - clamp01(m / 0.5);
        p.packed.box.scale.setScalar(Math.max(0.001, 0.4 + 0.6 * b));
        p.packed.box.visible = b > 0.002;
      } else {
        p.node.position.lerpVectors(p.ps, p.pd, t);
        p.node.quaternion.slerpQuaternions(p.qs, p.qd, t);
      }
    }
  }

  return {
    anim, holder, frame, built: dep, hasStates, detail,
    boxes: { stowed, deployed },
    bake, unbake,
    get baked() { return !!baked; },
    get morph() { return m; },
    setMorph,
    /** Meshes of the design, for overlays. */
    meshes() { const out = []; anim.traverse((o) => { if (o.isMesh && o.visible !== false) out.push(o); }); return out; },
    dispose() {
      unbake();
      anim.removeFromParent();
      disposeDesignObject(frame);
    },
  };
}
