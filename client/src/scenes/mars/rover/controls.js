import { clamp } from './model.js';

const DRIVE_KEYS = new Set(['KeyW', 'KeyS', 'KeyA', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const LIFT_KEYS = new Set(['Space', 'ShiftLeft', 'ShiftRight', 'KeyC']);
const STICK_RADIUS = 39;

// exit: Escape leaves the drive (a live drive on Mars). toggleAssist: G switches the stability control.
export function attachControls({ canvas, ui, toggleDig, dump, right, orbit, zoom, aircraft, liftButtons = [], exit, toggleAssist }) {
  const keys = new Set();
  const pointers = new Map();
  const liftPointers = new Map();
  let liftPulse = 0;
  let liftUntil = 0;
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  // The touch stick, drawn in hairlines: a square for its reach and a cross
  // that follows the thumb. No fills, no curves (the interface rules).
  const line = '1px solid var(--ink)';
  const ring = document.createElement('div');
  Object.assign(ring.style, {
    position: 'fixed', width: `${STICK_RADIUS * 2}px`, height: `${STICK_RADIUS * 2}px`, transform: 'translate(-50%, -50%)',
    border: line, boxSizing: 'border-box', pointerEvents: 'none',
  });
  const cross = document.createElement('div');
  Object.assign(cross.style, { position: 'absolute', left: '50%', top: '50%', width: '0', height: '0' });
  for (const [w, h] of [[13, 0], [0, 13]]) {
    const arm = document.createElement('div');
    Object.assign(arm.style, {
      position: 'absolute', left: `${-w / 2}px`, top: `${-h / 2}px`, width: `${w}px`, height: `${h}px`,
      borderTop: h ? '' : line, borderLeft: w ? '' : line,
    });
    cross.append(arm);
  }
  ring.append(cross);
  ring.hidden = true;
  ui.append(ring);

  function key(event, down) {
    if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]')) return;
    const code = event.code;
    if (DRIVE_KEYS.has(code) || (aircraft && LIFT_KEYS.has(code))) {
      event.preventDefault();
      if (down) keys.add(code);
      else keys.delete(code);
    } else if (code === 'KeyR') {
      event.preventDefault();
      if (down && !event.repeat) right?.();
    } else if (code === 'Escape' && exit) {
      event.preventDefault();
      if (down && !event.repeat) exit();
    } else if (code === 'KeyG' && toggleAssist) {
      event.preventDefault();
      if (down && !event.repeat) toggleAssist();
    } else if (!aircraft && (code === 'Space' || code === 'KeyE')) {
      event.preventDefault();
      if (down && !event.repeat) (code === 'Space' ? toggleDig : dump)();
    }
  }

  function showStick(pointer) {
    ring.hidden = !pointer;
    if (!pointer) return;
    ring.style.left = `${pointer.startX}px`;
    ring.style.top = `${pointer.startY}px`;
    const dx = clamp(pointer.x - pointer.startX, -STICK_RADIUS, STICK_RADIUS), dy = clamp(pointer.y - pointer.startY, -STICK_RADIUS, STICK_RADIUS);
    cross.style.transform = `translate(${dx}px, ${dy}px)`;
  }

  function addPointer(event) {
    if (event.button !== 0 || pointers.size === 2) return;
    const bounds = canvas.getBoundingClientRect();
    const left = event.clientX < bounds.left + bounds.width / 2;
    if (event.pointerType === 'mouse' && left) return;
    event.preventDefault();
    const pointer = {
      x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY,
      stick: left && event.pointerType !== 'mouse',
    };
    pointers.set(event.pointerId, pointer);
    canvas.setPointerCapture(event.pointerId);
    showStick(pointers.size === 1 && pointer.stick ? pointer : null);
  }

  function movePointer(event) {
    const pointer = pointers.get(event.pointerId);
    if (!pointer) return;
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;
    if (pointers.size === 2) {
      const other = [...pointers.values()].find((p) => p !== pointer);
      const before = Math.hypot(other.x - pointer.x, other.y - pointer.y);
      const after = Math.hypot(other.x - event.clientX, other.y - event.clientY);
      if (before > 1 && after > 1) zoom(before / after);
    } else if (!pointer.stick) orbit(dx, dy);
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    if (pointer.stick && pointers.size === 1) showStick(pointer);
  }

  function removePointer(event) {
    if (!pointers.delete(event.pointerId)) return;
    const remaining = pointers.values().next().value;
    if (remaining?.stick) {
      remaining.startX = remaining.x;
      remaining.startY = remaining.y;
      showStick(remaining);
    } else showStick(null);
  }

  function reset() {
    for (const id of pointers.keys()) {
      if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    }
    pointers.clear();
    keys.clear();
    for (const [id, { button }] of liftPointers) {
      if (button.hasPointerCapture(id)) button.releasePointerCapture(id);
    }
    liftPointers.clear();
    liftUntil = 0;
    showStick(null);
  }

  function nudgeLift(direction) {
    liftPulse = direction;
    liftUntil = performance.now() + 420;
  }

  liftButtons.forEach((button, i) => {
    const direction = i === 0 ? 1 : -1;
    button.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      liftPointers.set(event.pointerId, { button, direction });
      button.setPointerCapture(event.pointerId);
      nudgeLift(direction);
    }, options);
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      button.addEventListener(name, (event) => {
        liftPointers.delete(event.pointerId);
        if (name === 'pointercancel') liftUntil = 0;
      }, options);
    }
    button.addEventListener('click', (event) => {
      if (event.detail === 0) nudgeLift(direction);
    }, options);
  });

  window.addEventListener('keydown', (event) => key(event, true), options);
  window.addEventListener('keyup', (event) => key(event, false), options);
  window.addEventListener('blur', reset, options);
  canvas.addEventListener('pointerdown', addPointer, options);
  canvas.addEventListener('pointermove', movePointer, options);
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    canvas.addEventListener(name, removePointer, options);
  }
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    zoom(Math.exp(clamp(event.deltaY, -180, 180) * 0.002));
  }, { ...options, passive: false });

  return {
    read() {
      const pointer = pointers.size === 1 ? pointers.values().next().value : null;
      const x = pointer?.stick ? pointer.x - pointer.startX : 0;
      const y = pointer?.stick ? pointer.startY - pointer.y : 0;
      const scale = Math.max(STICK_RADIUS, Math.hypot(x, y));
      const down = (...codes) => codes.some((code) => keys.has(code)) ? 1 : 0;
      let lift = down('Space') - down('ShiftLeft', 'ShiftRight', 'KeyC');
      if (liftPointers.size) {
        for (const held of liftPointers.values()) lift += held.direction;
      } else if (performance.now() < liftUntil) lift += liftPulse;
      return {
        throttle: clamp(y / scale + down('KeyW', 'ArrowUp') - down('KeyS', 'ArrowDown'), -1, 1),
        steer: clamp(x / scale + down('KeyD', 'ArrowRight') - down('KeyA', 'ArrowLeft'), -1, 1),
        lift: clamp(lift, -1, 1),
      };
    },
    dispose() {
      listeners.abort();
      reset();
      ring.remove();
    },
  };
}
