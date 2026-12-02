// Orbit camera: one-finger drag turns, pinch or wheel zooms, a short tap
// selects. Everything eases toward a goal so reframing never jumps.
import * as THREE from 'three';

export function createOrbit(camera, dom, { onTap } = {}) {
  const cur = { yaw: 0.75, pitch: 0.3, dist: 8, target: new THREE.Vector3(0, 1, 0) };
  const goal = { yaw: cur.yaw, pitch: cur.pitch, dist: cur.dist, target: cur.target.clone() };
  const lim = { min: 0.3, max: 400, pitchMin: 0.04, pitchMax: 1.45 };
  const pts = new Map();
  let pinch0 = 0, dist0 = 0, down = null, idle = 99, ease = 5;

  const clampGoal = () => {
    goal.pitch = Math.min(lim.pitchMax, Math.max(lim.pitchMin, goal.pitch));
    goal.dist = Math.min(lim.max, Math.max(lim.min, goal.dist));
  };
  const spread = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };

  function onDown(e) {
    dom.setPointerCapture?.(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 1) down = { x: e.clientX, y: e.clientY, t: performance.now(), moved: 0 };
    if (pts.size === 2) { pinch0 = spread(); dist0 = goal.dist; down = null; }
    idle = 0; ease = 9;
  }
  function onMove(e) {
    const p = pts.get(e.pointerId); if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (pts.size === 1) {
      const s = 5.2 / Math.max(320, Math.min(dom.clientWidth, dom.clientHeight * 1.2));
      goal.yaw -= dx * s; goal.pitch += dy * s;
      if (down) down.moved += Math.abs(dx) + Math.abs(dy);
    } else if (pts.size === 2 && pinch0 > 0) {
      goal.dist = dist0 * pinch0 / Math.max(1, spread());
    }
    clampGoal(); idle = 0;
  }
  function onUp(e) {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (down && pts.size === 0 && down.moved < 8 && performance.now() - down.t < 450) onTap?.(e.clientX, e.clientY);
    if (pts.size < 2) pinch0 = 0;
    if (pts.size === 1) down = null;
    idle = 0;
  }
  function onWheel(e) {
    e.preventDefault();
    goal.dist *= Math.exp(Math.max(-60, Math.min(60, e.deltaY)) * 0.004);
    clampGoal(); idle = 0; ease = 9;
  }

  return {
    cur, goal, lim,
    get idle() { return idle; },
    attach() {
      dom.addEventListener('pointerdown', onDown);
      dom.addEventListener('pointermove', onMove);
      dom.addEventListener('pointerup', onUp);
      dom.addEventListener('pointercancel', onUp);
      dom.addEventListener('wheel', onWheel, { passive: false });
    },
    detach() {
      dom.removeEventListener('pointerdown', onDown);
      dom.removeEventListener('pointermove', onMove);
      dom.removeEventListener('pointerup', onUp);
      dom.removeEventListener('pointercancel', onUp);
      dom.removeEventListener('wheel', onWheel);
      pts.clear();
    },
    /** Ease toward a new view. speed: higher is snappier. */
    to({ target, dist, yaw, pitch, min, max }, speed = 2.6) {
      if (target) goal.target.copy(target);
      if (dist != null) goal.dist = dist;
      if (yaw != null) {
        // take the short way round
        const d = ((yaw - goal.yaw) % (Math.PI * 2) + Math.PI * 3) % (Math.PI * 2) - Math.PI;
        goal.yaw += d;
      }
      if (pitch != null) goal.pitch = pitch;
      if (min != null) lim.min = min;
      if (max != null) lim.max = max;
      clampGoal(); ease = speed;
    },
    jump() { cur.yaw = goal.yaw; cur.pitch = goal.pitch; cur.dist = goal.dist; cur.target.copy(goal.target); },
    update(dt, autoSpin = 0) {
      idle += dt;
      if (autoSpin && idle > 6 && pts.size === 0) goal.yaw += autoSpin * dt * Math.min(1, (idle - 6) / 3);
      const k = 1 - Math.exp(-dt * ease);
      cur.yaw += (goal.yaw - cur.yaw) * k;
      cur.pitch += (goal.pitch - cur.pitch) * k;
      cur.dist *= Math.exp(Math.log(goal.dist / cur.dist) * k);
      cur.target.lerp(goal.target, k);
      const cp = Math.cos(cur.pitch);
      camera.position.set(
        cur.target.x + cur.dist * cp * Math.cos(cur.yaw),
        cur.target.y + cur.dist * Math.sin(cur.pitch),
        cur.target.z + cur.dist * cp * Math.sin(cur.yaw),
      );
      if (camera.position.y < 0.05) camera.position.y = 0.05;
      camera.lookAt(cur.target);
    },
  };
}

/** Distance at which a sphere of radius r fills the view, for this camera. */
export function frameDistance(camera, r, margin = 1.15) {
  const v = THREE.MathUtils.degToRad(camera.fov) / 2;
  const h = Math.atan(Math.tan(v) * camera.aspect);
  return (r / Math.sin(Math.min(v, h))) * margin;
}

/** Distance at which a box of half width w and half height h, depth d, fits the view. */
export function frameBox(camera, w, h, d = 0, margin = 1.1) {
  const v = THREE.MathUtils.degToRad(camera.fov) / 2;
  const hz = Math.atan(Math.tan(v) * camera.aspect);
  return Math.max(h / Math.tan(v), w / Math.tan(hz)) * margin + d;
}
