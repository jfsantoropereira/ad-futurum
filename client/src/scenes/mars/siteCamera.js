import { MathUtils, Raycaster, Vector2, Vector3 } from 'three';

const { clamp, smoothstep } = MathUtils;
const angleDelta = (from, to) => Math.atan2(Math.sin(to - from), Math.cos(to - from));
// Below about 2° the ground plane becomes too sensitive to vertical motion.
const GRAZE_START = 0.012, GRAZE_FULL = 0.04;

function pair(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, spread: Math.hypot(dx, dy), angle: Math.atan2(dy, dx) };
}

/**
 * Ground gestures for a perspective camera with a target that moves in X/Z.
 * The scene owns its orbit, bounds and collisions. place() commits its pose
 * immediately so the projection used here is the one the next frame draws.
 */
export function siteCamera({
  canvas, hud, camera, distance, groundHeight, begin, drag, change, shift, place, tap, hover,
  locked = () => false, blocked = () => false, tapSlop = 6, tapTime = 450,
}) {
  const raycaster = new Raycaster(), ndc = new Vector2(), sample = new Vector3();
  const pointers = new Map();
  let rect, anchor, single, two, pending = 0;

  function ray(point) {
    camera.updateMatrixWorld();
    ndc.set(
      2 * (point.x - rect.left) / rect.width - 1,
      1 - 2 * (point.y - rect.top) / rect.height,
    );
    raycaster.setFromCamera(ndc, camera);
    return raycaster.ray;
  }

  function grab(point) {
    const r = ray(point);
    if (r.direction.y >= -GRAZE_START) return null;
    const above = (t) => {
      r.at(t, sample);
      return sample.y - groundHeight(sample.x, sample.z);
    };
    // The hit is only taken once. Use the plane at its height for subsequent
    // moves, so a small ridge passing under the finger cannot replace the hit.
    let low = 0, clearance = above(0);
    while (low < camera.far) {
      // Sample densely near the eye, even on a shallow ray with a distant hit.
      let high = Math.min(camera.far, low + Math.max(0.2, clearance * 0.5));
      clearance = above(high);
      if (clearance > 0) {
        low = high;
        continue;
      }
      for (let j = 0; j < 18; j++) {
        const mid = (low + high) / 2;
        if (above(mid) > 0) low = mid;
        else high = mid;
      }
      return r.at(high, new Vector3());
    }
    return null;
  }

  function weight(r, depth) {
    return depth > 0 ? smoothstep(-r.direction.y, GRAZE_START, GRAZE_FULL) : 0;
  }

  function anchorDepth(r) {
    return anchor && r.direction.y < 0 ? (anchor.y - r.origin.y) / r.direction.y : 0;
  }

  function moveGround(from, to, transform) {
    const dx = to.x - from.x, my = to.y - from.y;
    const sourceRay = ray(from);
    const sourceDepth = anchorDepth(sourceRay);
    const sourceWeight = weight(sourceRay, sourceDepth);
    if (transform) {
      change(transform);
      place();
    }
    if (locked()) return;

    let r = ray(to);
    const range = distance(), pixelScale = 2 * Math.tan(camera.fov * Math.PI / 360) / rect.height;
    // Ease the depth-based pan back to orbit speed as the ground disappears.
    const depthBlend = Math.min(sourceWeight, weight(r, anchorDepth(r)));
    const panScale = pixelScale * MathUtils.lerp(range, clamp(sourceDepth, range, range * 4), depthBlend);
    const tolerance = pixelScale * range * 0.015;
    const [rightX, , rightZ] = camera.matrixWorld.elements;
    const panX = (-dx * rightX + my * rightZ) * panScale;
    const panZ = (-dx * rightZ - my * rightX) * panScale;

    const { direction } = r;
    const horizontal = Math.hypot(direction.x, direction.z) || 1;
    const alongX = direction.x / horizontal, alongZ = direction.z / horizontal;
    let along = 0, low = -Infinity, high = Infinity;
    for (let i = 0; i < 12; i++) {
      const depth = anchorDepth(r);
      const exact = Math.min(sourceWeight, weight(r, depth));
      let x = panX, z = panZ;
      if (exact > 0) {
        r.at(depth, sample);
        x += (anchor.x - sample.x - x) * exact;
        z += (anchor.z - sample.z - z) * exact;
      }
      if (Math.hypot(x, z) < tolerance) {
        if (exact < 1) anchor = grab(to);
        break;
      }
      // Once the sideways error is gone, a change in terrain height moves
      // the hit along the ray. Bracket that correction if a bank overshoots.
      if (i > 0 && exact === 1) {
        const error = x * alongX + z * alongZ;
        if (error > 0) low = along;
        if (error < 0) high = along;
        if (Number.isFinite(low + high) && low < high) {
          const correction = (low + high) * 0.5 - along - error;
          x += correction * alongX;
          z += correction * alongZ;
        }
      }
      const { x: eyeX, z: eyeZ } = camera.position;
      shift(x, z);
      place();
      if (exact < 1 || (eyeX === camera.position.x && eyeZ === camera.position.z)) {
        anchor = grab(to);
        break;
      }
      along += (camera.position.x - eyeX) * alongX + (camera.position.z - eyeZ) * alongZ;
      r = ray(to);
    }
  }

  function startSingle(p, canTap) {
    single = { start: { x: p.x, y: p.y }, moved: 0, t: performance.now(), canTap, active: !canTap };
    anchor = !p.orbit && !locked() ? grab(p) : null;
  }

  function startPair() {
    const start = pair(...pointers.values());
    two = { start, last: start, mode: null, zoom: false, twist: false };
    anchor = locked() ? null : grab(start);
  }

  function movePair() {
    pending = 0;
    if (!two || blocked()) return;
    const current = pair(...pointers.values()), { start, last } = two;
    if (current.spread < 12 || start.spread < 12) {
      startPair();
      return;
    }
    const lift = Math.abs(current.y - start.y);
    const slide = Math.abs(current.x - start.x);
    const spreadChange = Math.abs(current.spread - start.spread) * 0.5;
    const twistArc = Math.abs(angleDelta(start.angle, current.angle)) * start.spread * 0.5;
    if (!two.mode) {
      // A two-finger vertical swipe with the fingers side by side tilts.
      // Pinch or twist takes over first when the fingers move apart.
      const sideBySide = Math.abs(Math.sin(start.angle)) < 0.5;
      if (sideBySide && lift >= 12 && slide < lift * 0.6 && Math.max(spreadChange, twistArc) < lift * 0.4) {
        two.mode = 'tilt';
        two.start = current;
      } else if (spreadChange >= 5 || twistArc >= 7 || slide >= 10 || lift >= 20) two.mode = 'transform';
      else return;
      drag?.();
    } else if (two.mode === 'tilt' && Math.max(spreadChange, twistArc) > Math.max(7, lift * 0.6)) {
      two.mode = 'transform';
    }

    if (two.mode === 'tilt') {
      moveGround(last, current, { dy: current.y - last.y });
    } else {
      const scale = two.zoom ? last.spread / current.spread : spreadChange >= 5 ? start.spread / current.spread : 1;
      const turn = two.twist ? angleDelta(last.angle, current.angle) : twistArc >= 7 ? angleDelta(start.angle, current.angle) : 0;
      two.zoom ||= spreadChange >= 5;
      two.twist ||= twistArc >= 7;
      moveGround(last, current, { scale, turn });
    }
    two.last = current;
  }

  function stopPair(flush = false) {
    if (pending) {
      cancelAnimationFrame(pending);
      pending = 0;
      if (flush) movePair();
    }
    two = null;
  }

  function reframed() {
    const next = canvas.getBoundingClientRect();
    const resized = rect && (next.width !== rect.width || next.height !== rect.height || next.left !== rect.left || next.top !== rect.top);
    rect = next;
    if (resized && pointers.size === 1) startSingle(pointers.values().next().value, false);
    if (resized && pointers.size === 2) {
      stopPair();
      startPair();
    }
  }

  function end(e) {
    if (!pointers.has(e.pointerId)) return;
    stopPair(e.type === 'pointerup');
    pointers.delete(e.pointerId);
    if (pointers.size) {
      startSingle(pointers.values().next().value, false);
    } else {
      const click = single?.canTap && single.moved < tapSlop && performance.now() - single.t <= tapTime;
      single = null;
      anchor = null;
      if (e.type === 'pointerup' && click && !blocked()) tap(e);
    }
  }

  function start(e) {
    if (blocked() || pointers.size >= 2 || e.button > 2) return;
    if (pointers.size && (e.pointerType !== 'touch' || pointers.values().next().value.type !== 'touch')) return;
    reframed();
    begin();
    canvas.setPointerCapture(e.pointerId);
    const p = { x: e.clientX, y: e.clientY, orbit: e.button === 2 || e.shiftKey, type: e.pointerType, dragging: false };
    pointers.set(e.pointerId, p);
    if (pointers.size === 1) startSingle(p, e.button === 0 && !e.shiftKey);
    else {
      single = null;
      startPair();
    }
  }

  function joinHud(e) {
    if (pointers.size !== 1 || e.pointerType !== 'touch' || pointers.values().next().value.type !== 'touch' ||
        !e.target.closest('button') || blocked()) return;
    // Retarget the release to the canvas so the HUD button doesn't activate.
    e.preventDefault();
    start(e);
  }

  const on = {
    pointerdown: start,
    pointermove(e) {
      const p = pointers.get(e.pointerId);
      if (!p) {
        if (hover && e.pointerType === 'mouse' && !blocked()) hover(e);
        return;
      }
      if (blocked()) return;
      reframed();
      const from = { x: p.x, y: p.y };
      p.x = e.clientX;
      p.y = e.clientY;
      if (two) {
        if (!pending) pending = requestAnimationFrame(movePair);
        return;
      }
      if (!single.active) {
        single.moved = Math.max(single.moved, Math.hypot(p.x - single.start.x, p.y - single.start.y));
        if (single.moved < tapSlop) return;
        from.x = single.start.x;
        from.y = single.start.y;
        single.active = true;
      }
      if (!p.dragging) {
        p.dragging = true;
        drag?.(p.orbit);
      }
      if (p.orbit || locked()) {
        change({ dx: p.x - from.x, dy: p.y - from.y });
        place();
      } else moveGround(from, p);
    },
    pointerup: end,
    pointercancel: end,
    lostpointercapture: end,
    contextmenu(e) { e.preventDefault(); },
    wheel(e) {
      if (blocked()) return;
      e.preventDefault();
      reframed();
      const at = { x: e.clientX, y: e.clientY };
      const units = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
      const scale = Math.exp(clamp(e.deltaY * units, -240, 240) * 0.0012);
      begin();
      drag?.();
      anchor = locked() ? null : grab(at);
      moveGround(at, at, { scale });
      // A wheel event during a drag changes which ground is under the finger.
      if (two) startPair();
      else if (single) startSingle(pointers.values().next().value, false);
      else anchor = null;
    },
  };
  const options = { passive: false };
  return {
    get active() { return pointers.size > 0; },
    listen(enabled) {
      const method = enabled ? 'addEventListener' : 'removeEventListener';
      for (const [name, handler] of Object.entries(on)) canvas[method](name, handler, options);
      hud?.[method]('pointerdown', joinHud, options);
    },
    reset() {
      stopPair();
      for (const id of pointers.keys()) {
        if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
      }
      pointers.clear();
      single = anchor = null;
    },
  };
}
