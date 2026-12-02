// Terrain shadows from a heightfield, baked on the CPU.
//
// For the current sun direction each cell stores how far the ground there lies
// below the "shadow ceiling": the lowest height a point above that cell must
// have to see the sun over everything up-sun of it. Positive = in shadow by
// that many metres, so anything standing there (a rover, a ship) can test its
// own height against it too. One sweep per level, O(cells).
//
// Four nested square grids around the focus, each 4x coarser than the last,
// cover a few hundred metres at 2 m out to the far crater rim at 128 m. A
// coarser level feeds the up-sun edge of the finer one, so a far hill's shadow
// carries into the near grid. Work is cut into slices of a few milliseconds;
// the sun moves 15 degrees an hour, so a re-bake every quarter degree is
// about once a minute.
//
// With the sun down the levels still carry the ground height (contact shade
// needs it at night too); the shadow term is then simply "lit".
//
// First picture fast, the rest after. A level is first sampled at every fourth
// cell and filled in between (a sixteenth of the calls: the whole first bake
// is then a few hundred milliseconds, not seconds), and swept. Once every
// level stands like that the samples are doubled, level by level from the
// finest, in the same slices, until each is at its full count; each step is
// swept again. settle() runs the first pass now and leaves the rest to
// update(); flush() runs all of it. The finished bake is the same either way.
//
// Ground that changes (digging, piles, graded pads) is passed in as boxes with
// touch(x0, z0, x1, z1): only the cells inside are sampled again, and the sweep
// restarts at the box and runs down-sun until a row comes out unchanged.
import * as THREE from 'three';

export const HF_LEVELS = 4;
const REBAKE = 0.25 * Math.PI / 180;
const BOX_WAIT_MS = 200;        // changed ground is gathered this long before it is baked
const SPARSE_FROM = 2;          // levels from this one up sample every other cell

export function createHeightShadow({ n = 512, cells = [2, 8, 32, 128], budgetMs = 4 } = {}) {
  const half = THREE.DataUtils.toHalfFloat;
  const levels = cells.map((cell) => {
    const data = new Uint16Array(n * n * 2);
    const tex = new THREE.DataTexture(data, n, n, THREE.RGFormat, THREE.HalfFloatType);
    tex.minFilter = tex.magFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return { cell, tex, data, h: null, M: new Float32Array(n * n), next: null, cx: NaN, cz: NaN, ncx: 0, ncz: 0, sampled: false, key: -1, patch: null, base: 0, moved: false, stride: 1 };
  });
  // How many cells apart a level's true samples end up: the two far levels stay at every other cell.
  const goal = (L) => (L >= SPARSE_FROM ? 2 : 1);
  const FIRST = 4;
  const rects = levels.map(() => new THREE.Vector4(0, 0, 1, 0));
  const scale = new THREE.Vector4(1, 1, 1, 1), on = new THREE.Vector4(0, 0, 0, 0);
  const sun = new THREE.Vector3(0, 1, 0), baked = new THREE.Vector3(0, 0, 0);
  let heightFn = null, sunKey = 0, tanEl = 1, sunOk = false, sunSet = false, gen = null;
  let groundVersion = 0, boxes = [], boxAt = 0, force = false;
  const focus = new THREE.Vector3();
  const scratch = new Float32Array(n * n);     // one sweep runs at a time
  const stats = { samples: 0, sweeps: 0, patches: 0, refines: 0 };
  let coarseFirst = true;

  const setComp = (v, i, x) => { if (i === 0) v.x = x; else if (i === 1) v.y = x; else if (i === 2) v.z = x; else v.w = x; };

  /** Bilinear read of a level's ceiling at a world position (clamped to its edge). */
  function ceilingAt(lv, x, z) {
    const m = n - 1;
    let fx = (x - lv.cx) / lv.cell + m / 2, fz = (z - lv.cz) / lv.cell + m / 2;
    fx = fx < 0 ? 0 : fx > m ? m : fx; fz = fz < 0 ? 0 : fz > m ? m : fz;
    const i = Math.min(m - 1, Math.floor(fx)), j = Math.min(m - 1, Math.floor(fz)), tx = fx - i, tz = fz - j, o = j * n + i, M = lv.M;
    return (M[o] * (1 - tx) + M[o + 1] * tx) * (1 - tz) + (M[o + n] * (1 - tx) + M[o + n + 1] * tx) * tz;
  }

  function wantCentre(lv) {
    const snap = lv.cell * n / 8;
    const fx = Math.round(focus.x / snap) * snap, fz = Math.round(focus.z / snap) * snap;
    if (!lv.sampled && !lv.next) return [fx, fz];
    const cx = lv.next ? lv.ncx : lv.cx, cz = lv.next ? lv.ncz : lv.cz;
    const lim = lv.cell * n / 4;
    return Math.abs(focus.x - cx) > lim || Math.abs(focus.z - cz) > lim ? [fx, fz] : null;
  }

  /** Fills the cells that hold no number from the samples `st` cells apart, straight lines between them. */
  function fill(out, st) {
    const last = Math.floor((n - 1) / st) * st;
    for (let j = 0; j < n; j++) {
      const j0 = Math.min(j - (j % st), last), j1 = Math.min(j0 + st, last), tz = j1 > j0 ? (j - j0) / st : 0;
      for (let i = 0; i < n; i++) {
        const o = j * n + i;
        if (out[o] === out[o]) continue;
        const i0 = Math.min(i - (i % st), last), i1 = Math.min(i0 + st, last), tx = i1 > i0 ? (i - i0) / st : 0;
        out[o] = (out[j0 * n + i0] * (1 - tx) + out[j0 * n + i1] * tx) * (1 - tz) + (out[j1 * n + i0] * (1 - tx) + out[j1 * n + i1] * tx) * tz;
      }
    }
  }

  /** Heights for a level at a new centre; cells shared with the old grid are copied. */
  function* sample(L, cx, cz) {
    const lv = levels[L], c = lv.cell, m = (n - 1) / 2;
    const out = new Float32Array(n * n);
    lv.next = out; lv.ncx = cx; lv.ncz = cz;
    const di = lv.sampled ? Math.round((cx - lv.cx) / c) : 1e9, dj = lv.sampled ? Math.round((cz - lv.cz) / c) : 1e9;
    // A level seen for the first time is sampled coarsely and refined later (see
    // refine); one that moves keeps the spacing it has reached. The two far levels
    // never go below every other cell: at 32 m and 128 m a shadow kilometres long
    // does not show the difference. (Grids move in steps of 64 cells, so the pattern holds.)
    const st = lv.sampled ? lv.stride : Math.max(goal(L), coarseFirst ? FIRST : 1);
    for (let j = 0; j < n; j++) {
      const z = cz + (j - m) * c, oj = j + dj, rowOk = oj >= 0 && oj < n;
      let fresh = 0;
      for (let i = 0; i < n; i++) {
        const oi = i + di;
        if (rowOk && oi >= 0 && oi < n) out[j * n + i] = lv.h[oj * n + oi];
        else if (st > 1 && (i % st || j % st)) out[j * n + i] = NaN;
        else { out[j * n + i] = heightFn(cx + (i - m) * c, z, c); fresh++; }
      }
      // A copied row costs nothing: do not hand the frame back for it.
      if (fresh) yield;
    }
    if (st > 1) { fill(out, st); yield; }
    lv.h = out; lv.next = null; lv.cx = cx; lv.cz = cz; lv.sampled = true; lv.key = -1; lv.patch = null; lv.moved = true; lv.stride = st;
    stats.samples++;
    // Its ceiling changes, so everything finer has to be swept again.
    for (let k = 0; k < L; k++) levels[k].key = -1;
  }

  /** Doubles a level's samples: the cells halfway between the ones it has are read, the rest filled in again. */
  function* refine(L) {
    const lv = levels[L], c = lv.cell, m = (n - 1) / 2, h = lv.h, old = lv.stride, st = old / 2, cx = lv.cx, cz = lv.cz;
    for (let j = 0; j < n; j += st) {
      const z = cz + (j - m) * c, known = j % old === 0;
      for (let i = known ? st : 0; i < n; i += known ? old : st) h[j * n + i] = heightFn(cx + (i - m) * c, z, c);
      yield;
      // The level was moved meanwhile: its new grid was sampled at the old spacing, start again on that one.
      if (lv.h !== h) return;
    }
    if (st > 1) {
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) if (i % st || j % st) h[j * n + i] = NaN;
      fill(h, st);
      yield;
    }
    lv.stride = st; lv.key = -1; lv.patch = null; lv.moved = true;
    stats.refines++;
    for (let k = 0; k < L; k++) levels[k].key = -1;
  }

  /** Changed ground: sample the cells inside each box again and note what a sweep has to redo. */
  function* resample(list) {
    for (let L = 0; L < levels.length; L++) {
      const lv = levels[L], c = lv.cell, m = (n - 1) / 2, h = lv.h;
      if (!lv.sampled) continue;
      for (const [x0, z0, x1, z1] of list) {
        // A change much smaller than a cell of a coarse level does not show in it.
        if (L > 0 && Math.max(x1 - x0, z1 - z0) < c * 0.5) continue;
        const i0 = Math.max(0, Math.floor((x0 - lv.cx) / c + m)), i1 = Math.min(n - 1, Math.ceil((x1 - lv.cx) / c + m));
        const j0 = Math.max(0, Math.floor((z0 - lv.cz) / c + m)), j1 = Math.min(n - 1, Math.ceil((z1 - lv.cz) / c + m));
        if (i0 > i1 || j0 > j1) continue;
        let changed = false;
        for (let j = j0; j <= j1; j++) {
          for (let i = i0; i <= i1; i++) {
            const v = heightFn(lv.cx + (i - m) * c, lv.cz + (j - m) * c, c), o = j * n + i;
            if (Math.abs(v - h[o]) > 1e-3) { h[o] = v; changed = true; }
          }
          yield;
        }
        if (!changed) continue;
        const p = lv.patch;
        lv.patch = p ? { i0: Math.min(p.i0, i0), i1: Math.max(p.i1, i1), j0: Math.min(p.j0, j0), j1: Math.max(p.j1, j1) } : { i0, i1, j0, j1 };
        lv.moved = true;
        for (let k = 0; k < L; k++) levels[k].key = -1;
      }
    }
  }

  function* sweep(L) {
    const lv = levels[L], c = lv.cell, h = lv.h, M = lv.M, m = (n - 1) / 2, last = n - 1, data = lv.data;
    const up = L + 1 < levels.length && levels[L + 1].key === sunKey ? levels[L + 1] : null;
    // Only a box of heights changed since a complete sweep for this sun: redo from there.
    const part = lv.key === sunKey ? lv.patch : null;
    lv.patch = null;
    const key = sunKey, tan = tanEl, flat = !sunOk;
    const hx = sun.x, hz = sun.z, hl = Math.hypot(hx, hz) || 1;
    const sx = hx / hl, sz = hz / hl;
    const alongX = Math.abs(sx) >= Math.abs(sz);
    const d = alongX ? Math.sign(sx) || 1 : Math.sign(sz) || 1;     // step toward the sun on the major axis, cells
    const slip = (alongX ? sz / Math.abs(sx) : sx / Math.abs(sz)) || 0;   // drift on the other axis per step, cells (0 for a sun straight overhead)
    const drop = c * Math.sqrt(1 + slip * slip) * tan;              // the ceiling falls this much per step
    const unit = part ? lv.unit : c * Math.max(tan, 0.02);
    const S = scratch;
    let aFrom = 0, boxTo = -1, boxLo = 0, boxHi = last, lo = 0, hi = last;
    if (part) {
      const p0 = alongX ? part.i0 : part.j0, p1 = alongX ? part.i1 : part.j1;
      boxLo = alongX ? part.j0 : part.i0; boxHi = alongX ? part.j1 : part.i1;
      aFrom = d > 0 ? last - p1 : p0; boxTo = d > 0 ? last - p0 : p1;
      lo = boxLo; hi = boxHi;
    }
    for (let a = aFrom; a < n; a++) {
      const p = d > 0 ? last - a : a, q = p + d, edge = q < 0 || q > last;
      const inBox = a <= boxTo;
      if (part && inBox) { if (boxLo < lo) lo = boxLo; if (boxHi > hi) hi = boxHi; }
      const b0s = lo < 0 ? 0 : lo, b1s = hi > last ? last : hi;
      let cLo = n, cHi = -1;
      for (let b = b0s; b <= b1s; b++) {
        const o = alongX ? b * n + p : p * n + b;
        const f = b + slip;
        let inc;
        if (flat) inc = -1e6;
        else if (edge || f < 0 || f > last) {
          if (up) {
            const wx = lv.cx + ((alongX ? q : f) - m) * c, wz = lv.cz + ((alongX ? f : q) - m) * c;
            inc = ceilingAt(up, wx, wz);
          } else inc = -1e6;
        } else {
          const b0 = Math.min(last - 1, Math.floor(f)), t = f - b0;
          const o0 = alongX ? b0 * n + q : q * n + b0, o1 = alongX ? o0 + n : o0 + 1;
          inc = M[o0] * (1 - t) + M[o1] * t;
        }
        const ceil = inc - drop, top = ceil > h[o] ? ceil : h[o];
        if (part) {
          if ((inBox && b >= boxLo && b <= boxHi) || Math.abs(top - M[o]) > 1e-4) { if (b < cLo) cLo = b; if (b > cHi) cHi = b; }
          const s = (ceil - h[o]) / unit;
          data[o * 2] = half(s < -4 ? -4 : s > 30000 ? 30000 : s);
          data[o * 2 + 1] = half(h[o] - lv.base);
        } else S[o] = (ceil - h[o]) / unit;
        M[o] = top;
      }
      if (part) {
        // Nothing moved in this row and the box is behind: the rest stands as it was.
        if (cHi < 0 && !inBox) break;
        if (cHi < 0) { lo = boxLo; hi = boxHi; } else { lo = Math.floor(cLo - 1 - slip); hi = Math.ceil(cHi + 1 - slip); }
      }
      if ((a & 7) === 7) yield;
    }
    if (part) stats.patches++;
    else {
      // The heights are written only when they changed: a sun that moved leaves them be.
      const base = lv.moved ? h[Math.floor(n / 2) * n + Math.floor(n / 2)] : lv.base, heights = lv.moved;
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          const o = j * n + i, s = S[o];
          data[o * 2] = half(s < -4 ? -4 : s > 30000 ? 30000 : s);
          if (heights) data[o * 2 + 1] = half(h[o] - base);
        }
        if ((j & 7) === 7) yield;
      }
      lv.base = base; lv.unit = unit;
      rects[L].set(lv.cx - (m + 0.5) * c, lv.cz - (m + 0.5) * c, 1 / (n * c), base);
      setComp(scale, L, unit);
      setComp(on, L, 1);
      stats.sweeps++;
    }
    lv.tex.needsUpdate = true;
    if (L === 0 && lv.moved) groundVersion++;
    lv.moved = false;
    // More ground may have changed while this ran; that is the next sweep's.
    lv.key = key;
  }

  const stale = (lv) => lv.sampled && (lv.key !== sunKey || !!lv.patch);
  const boxesDue = (now = force) => boxes.length > 0 && (now || performance.now() - boxAt >= BOX_WAIT_MS);
  const rough = () => levels.findIndex((lv, L) => lv.sampled && !lv.next && lv.stride > goal(L));
  function* work() {
    for (;;) {
      let did = false;
      if (boxesDue()) { const list = boxes; boxes = []; yield* resample(list); did = true; }
      for (let L = levels.length - 1; L >= 0; L--) {
        const lv = levels[L], want = wantCentre(lv);
        if (want) { yield* sample(L, want[0], want[1]); did = true; }
        if (sunSet && stale(lv)) { yield* sweep(L); did = true; }
      }
      // Every level is in place: sharpen one, the finest first, then go round again to sweep it.
      if (!did) { const L = rough(); if (L >= 0) { yield* refine(L); did = true; } }
      if (!did) return;
    }
  }
  /** Work that the picture waits for: ground not read at all yet, or not swept for this sun. */
  const first = (now = force) => !!heightFn && (boxesDue(now) || levels.some((lv) => !!lv.next || wantCentre(lv) || (sunSet && stale(lv))));
  const pending = (now = force) => first(now) || (!!heightFn && rough() >= 0);

  return {
    textures: levels.map((lv) => lv.tex), rects, scale, on, levels, stats,
    get busy() { return !!gen || pending(true); },
    /** Goes up whenever the finest level's ground heights change (the contact map reads them). */
    get groundVersion() { return groundVersion; },
    /** fn(x, z, cell) -> ground height in metres, or null for none. */
    setHeight(fn) {
      heightFn = fn; gen = null; boxes = [];
      for (const lv of levels) { lv.sampled = false; lv.next = null; lv.key = -1; lv.patch = null; }
      on.set(0, 0, 0, 0);
    },
    /**
     * The ground changed. With a box (grading, digging, a pile) only what it
     * touches is sampled and swept again; without one, everything.
     */
    touch(x0, z0, x1, z1) {
      if (!heightFn) return;
      if (!(x1 >= x0 && z1 >= z0)) {
        for (const lv of levels) { lv.sampled = false; lv.next = null; lv.key = -1; lv.patch = null; }
        gen = null; boxes = [];
        return;
      }
      if (!boxes.length) boxAt = performance.now();
      // Many small changes in a row (a blade moving) become one box.
      const near = boxes.find((b) => x0 <= b[2] + 4 && x1 >= b[0] - 4 && z0 <= b[3] + 4 && z1 >= b[1] - 4);
      if (near) { near[0] = Math.min(near[0], x0); near[1] = Math.min(near[1], z0); near[2] = Math.max(near[2], x1); near[3] = Math.max(near[3], z1); }
      else boxes.push([x0, z0, x1, z1]);
    },
    setSun(dir, elevationDeg) {
      const ok = elevationDeg > 0.4;
      // While a bake is running the sun has to move a good deal more before it is
      // started over: a sun swung quickly (arriving from orbit) is followed in whole bakes.
      if (ok && (!sunOk || !sunSet || baked.angleTo(dir) > (gen ? REBAKE * 8 : REBAKE))) { sun.copy(dir); baked.copy(sun); sunKey++; tanEl = Math.tan(elevationDeg * Math.PI / 180); }
      else if (!ok && (sunOk || !sunSet)) sunKey++;
      sunOk = ok; sunSet = true;
    },
    /** Run a slice of pending work. */
    update(f, ms = budgetMs) {
      focus.copy(f);
      if (!heightFn) return;
      force = ms > 1000;
      if (!gen) { if (!pending()) return; gen = work(); }
      const t0 = performance.now();
      do { if (gen.next().done) { gen = null; break; } } while (performance.now() - t0 < ms);
    },
    /** Finish everything now (screenshots, measuring). */
    flush(f) { this.update(f || focus, 1e9); this.update(f || focus, 1e9); },
    /**
     * Finish the first pass now: every level read (coarsely, if new) and swept, so
     * the first frame has its hill shadows. The sharpening is left to update().
     */
    settle(f) {
      if (f) focus.copy(f);
      if (!heightFn) return;
      force = true;
      for (let guard = 0; guard < 1e6 && first(true); guard++) {
        if (!gen) gen = work();
        if (gen.next().done) gen = null;
      }
    },
    /** false: read every level in full the first time (the finished bake is the same; it takes longer to appear). */
    set coarseFirst(v) { coarseFirst = !!v; },
    /** True while levels are still being sharpened after their first pass. */
    get refining() { return !!heightFn && rough() >= 0; },
    dispose() { for (const lv of levels) lv.tex.dispose(); },
  };
}
