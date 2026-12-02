// The height field of a Mars site: a pure function of (x, z) and of the cell
// size the ground is drawn at. No three.js, no DOM: the browser draws from it
// and the server's machines stand on it.
//
// Site frame: origin at the site centre, +X east, +Y up, +Z south, metres.
//
// Height model, all in metres:
//   MOLA 463 m grid (and for Jezero a 20 m CTX grid near the base, blended into
//   MOLA across its edge), bicubic
//   - planet curvature (x^2 + z^2) / 2R, so the far rim really sits on the horizon
//   + buttes and (off the real data) plateau scarps; at Korolev the ice cliff,
//     its seracs, slots, collapsed stretches, debris apron and crevasses
//   + ledges: steep ground is cut into the benches and risers of a column of
//     hard and soft layers, the same column the shader paints on the face
//   + fractal relief and craters below the data resolution
//   + ripples and dunes (Jezero) or polygon troughs (Korolev) below 30 m
//   + the worked ground of the site's layout (works.js): graded planes, roads,
//     slabs, pits, banks, heaps.
// Nothing is kept back round the site's origin any more: the first bases stood
// there on protected ground, and they are gone. The only ground kept from the
// landmarks is the building ground named in sites.js; the only ground the ice
// cliff stands back from is what the layout lists.
// The height is a continuous function: tools/mars/steps.mjs scans it for jumps.
//
// Every engine must give the same bits, so nothing here calls Math.sin, cos,
// atan2, hypot or the ** operator: those come from math.js. What is left of
// Math (floor, abs, min, max, sqrt, imul, fround) is fixed by the language.
// The caches inside (crater cells, wild buttes, steepness tiles) hold values
// that depend on their key alone, so the order of calls changes nothing.
import { sin, cos, atan, atan2, hypot, pow } from './math.js';
import { mulberry32, createNoise2D } from './noise.js';
import { makeColumn, makeLedges, bedShift } from './strata.js';
import { STYLES, WILD_STYLES, SITE_CFG, PLAIN_CFG } from './sites.js';

export const R_CURV = 3389500;        // radius the ground curves away at, m

export const smooth = (a, b, x) => { let t = (x - a) / (b - a); t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * (3 - 2 * t); };
export const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
// Weight of a feature of wavelength lam on a grid of cell size c: 0 below 2 cells, 1 above 4.
export const lw = (lam, c) => { const t = lam / c * 0.5 - 1; return t <= 0 ? 0 : t >= 1 ? 1 : t; };

export function hash(ix, iz, seed) {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return h ^ (h >>> 16);
}
export const u01 = (h, k) => (((Math.imul(h ^ Math.imul(k, 0x9e3779b1), 0x85ebca6b) >>> 8) & 0xffff) / 65536);

function cubic(p0, p1, p2, p3, t) {
  return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
}

/** Catmull-Rom sample of an n x n grid centred on the origin (same kernel as tools/mars/fetch_mola.py). */
export function gridCR(g, n, sp, x, z) {
  const half = (n - 1) / 2;
  const fx = clamp(x / sp + half, 0, n - 1), fz = clamp(z / sp + half, 0, n - 1);
  const ix = Math.floor(fx), iz = Math.floor(fz), tx = fx - ix, tz = fz - iz;
  const m = n - 1;
  const c0 = clamp(ix - 1, 0, m), c1 = ix, c2 = clamp(ix + 1, 0, m), c3 = clamp(ix + 2, 0, m);
  let r0, r1, r2, r3;
  for (let k = 0; k < 4; k++) {
    const row = clamp(iz - 1 + k, 0, m) * n;
    const v = cubic(g[row + c0], g[row + c1], g[row + c2], g[row + c3], tx);
    if (k === 0) r0 = v; else if (k === 1) r1 = v; else if (k === 2) r2 = v; else r3 = v;
  }
  return cubic(r0, r1, r2, r3, tz);
}

// ---------------------------------------------------------------------------
// The height field. Pure function of (x, z) and the cell size it is drawn at.

/**
 * data: { meta, mola, detail } from data.js. works: the worked ground of the
 * site's layout (createWorks() of works.js), or null for the ground as it lay.
 */
export function makeField(siteId, data, works = null) {
  const { meta, mola, detail } = data;
  const polar = siteId === 'korolev';
  const cfg = SITE_CFG[siteId] || PLAIN_CFG;
  const seed = polar ? 7331 : 2021;
  const rnd = mulberry32(seed);
  const nA = createNoise2D(rnd), nB = createNoise2D(rnd), nC = createNoise2D(rnd), nD = createNoise2D(rnd), nE = createNoise2D(rnd);

  const mn = meta.n, msp = meta.spacing_m;
  const dn = meta.detail?.n || 0, dsp = meta.detail?.spacing_m || 1;
  const dLim = detail ? (dn - 1) / 2 * dsp - 2 * dsp : -1;
  // The fine grid hands over to the coarse one across this many metres, so the two never meet at a step.
  const dBlend = detail ? Math.min(12 * dsp, dLim * 0.5) : 0;
  const dataLim = (mn - 1) / 2 * msp;

  function macroRaw(x, z) {
    if (!detail) return gridCR(mola, mn, msp, x, z);
    const out = Math.max(Math.abs(x), Math.abs(z));
    if (out >= dLim) return gridCR(mola, mn, msp, x, z);
    const fine = gridCR(detail, dn, dsp, x, z);
    if (out <= dLim - dBlend) return fine;
    return fine + (gridCR(mola, mn, msp, x, z) - fine) * smooth(dLim - dBlend, dLim, out);
  }
  const E0 = macroRaw(0, 0);
  const macro = (x, z) => macroRaw(x, z) - E0 - (x * x + z * z) / (2 * R_CURV);

  // Korolev ice outline.
  const ice = meta.ice;
  const icx = ice?.centre[0] || 0, icz = ice?.centre[1] || 0, radii = ice?.radii || [], nr = radii.length;
  /** Metres inside the ice (+) or outside it (-). */
  function iceDist(x, z) {
    if (!ice) return -1e5;
    const dx = x - icx, dz = z - icz, r = hypot(dx, dz);
    if (r < 15000) return 1e5;
    if (r > 40000) return -1e5;
    const k = ((atan2(dx, -dz) / (2 * Math.PI)) * nr + nr) % nr, i0 = Math.floor(k), t = k - i0;
    let edge = radii[i0] * (1 - t) + radii[(i0 + 1) % nr] * t;
    edge += 70 * nC(x / 180, z / 180) + 18 * nC(x / 40 + 9, z / 40);
    return edge - r;
  }
  /** 1 on the ice dome, 0 off it; the edge is softened to at least one cell c. */
  function iceAt(x, z, c = 0) {
    if (!ice) return 0;
    const w = Math.max(8, c * 1.2);
    return smooth(-w, w, iceDist(x, z));
  }
  /**
   * The ice as painted, from the distance to its edge: half exactly on the
   * edge, on any grid, so the paint and materialAt() agree. (The cliff stands
   * wholly inside the edge; what lies in front of it is rubble, not frost.)
   */
  function iceLook(x, z, c, idist = iceDist(x, z)) {
    if (!ice) return 0;
    const w = Math.max(8, c * 1.2);
    return smooth(-w, w, idist);
  }

  // Octaves of relief, large to small. Weights say how much the data already holds.
  const OCT = [640, 320, 160, 80, 40, 20, 10, 5, 2.5, 1.25, 0.62];
  const AMP = OCT.map((l) => (l >= 40 ? 0.0055 : 0.008) * l);
  const OFF = OCT.map((_, i) => i * 17.31);
  const molaGap = OCT.map((l) => (l >= 640 ? 0.6 : 1));
  const ctxGap = OCT.map((l) => (l >= 80 ? 0 : l >= 40 ? 0.5 : 1));
  const BIG = OCT.findIndex((l) => l < 40);          // octaves before this one shape the ledges

  // Crater populations: cell m, density, rMin, rMax, seed.
  const C_CS = [420, 70, 13, 3.2], C_DENS = [0.55, 0.5, 0.42, 0.25], C_MIN = [18, 3.5, 0.7, 0.35], C_MAX = [110, 20, 3.8, 0.9], C_SEED = [11, 12, 13, 14];
  // What each cell of each population holds, worked out once: the powers in the
  // size law cost more than everything else in a height sample put together.
  const CT = 4096, CF = 8;
  const cKeyX = new Int32Array(4 * CT).fill(0x7fffffff), cKeyZ = new Int32Array(4 * CT);
  const cDat = new Float64Array(4 * CT * CF);       // has, rr, cx, cz, depth share, young, phase 1, phase 2
  function craterCell(p, gx, gz) {
    const slot = p * CT + ((Math.imul(gx, 73856093) ^ Math.imul(gz, 19349663)) & (CT - 1)), o = slot * CF;
    if (cKeyX[slot] === gx && cKeyZ[slot] === gz) return o;
    cKeyX[slot] = gx; cKeyZ[slot] = gz;
    const h = hash(gx, gz, C_SEED[p]);
    if (u01(h, 1) > C_DENS[p]) { cDat[o] = 0; return o; }
    const cs = C_CS[p];
    cDat[o] = 1;
    cDat[o + 1] = C_MIN[p] * pow(C_MAX[p] / C_MIN[p], pow(u01(h, 2), 1.7));
    cDat[o + 2] = (gx + u01(h, 3)) * cs; cDat[o + 3] = (gz + u01(h, 4)) * cs;
    cDat[o + 4] = 0.1 + 0.2 * u01(h, 5); cDat[o + 5] = u01(h, 6);
    cDat[o + 6] = u01(h, 7) * 6.2832; cDat[o + 7] = u01(h, 8) * 6.2832;
    return o;
  }
  // The craters round the cell last asked about, per population: samples come in
  // rows, so the next one is nearly always in the same cell.
  // (Copied out of the table above, not pointed into it: two of the nine cells may share a slot there.)
  const cbX = new Int32Array(4).fill(0x7fffffff), cbZ = new Int32Array(4), cbN = new Int32Array(4), cbD = new Float64Array(4 * 9 * CF);
  function craterBlock(p, gx, gz) {
    if (cbX[p] === gx && cbZ[p] === gz) return cbN[p];
    cbX[p] = gx; cbZ[p] = gz;
    let n = 0;
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const o = craterCell(p, gx + i, gz + j);
      if (cDat[o] === 0) continue;
      const d = (p * 9 + n++) * CF;
      for (let k = 0; k < CF; k++) cbD[d + k] = cDat[o + k];
    }
    return (cbN[p] = n);
  }

  // ---- round 2: landmarks, ledges, the ice cliff.
  const FORM_LAM = 400;            // buttes and scarps stay in the mesh out to several km
  const LEDGE_LAM = 24;
  const column = makeColumn(cfg.column);
  const ledge = makeLedges(column);
  const phase = cfg.phase || 0;
  const flats = cfg.flats || [];
  const windX = cfg.wind[0], windZ = cfg.wind[1];
  /** 1 inside ground kept for building, 0 away from it. */
  function flatAt(x, z) {
    let w = 0;
    for (let k = 0; k < flats.length; k++) {
      const f = flats[k], u = Math.abs(x - f.x) - f.hx, v = Math.abs(z - f.z) - f.hz;
      const d = hypot(Math.max(u, 0), Math.max(v, 0));
      if (d < f.m) w = Math.max(w, smooth(f.m, 0, d));
    }
    return w;
  }
  const reachOf = (b) => b.r * b.el * (1.25 + 0.66 * b.h / b.r) * 1.45;
  const buttes = (cfg.buttes || []).map((b, i) => {
    const h = hash(i, 77, seed);
    const dir = b.dir ?? u01(h, 3) * 6.283;
    return { ...b, st: STYLES[b.style] || STYLES.stack, c: cos(b.rot), s: sin(b.rot), p1: u01(h, 1) * 6.283, p2: u01(h, 2) * 6.283, p3: u01(h, 3) * 6.283, dc: cos(dir), ds: sin(dir), reach: reachOf(b) };
  });
  // Tags the last H() call left behind: what the surface is made of there, and
  // a few values worth not working out twice.
  // (dune: how much of a dune stands here, 0..1. Nothing is drawn from it; the material map calls dune sand loose.)
  // (wk: what worked ground lies on top, a code of works.js SURFACES, 0 on natural ground. lift: metres the works raised or cut it.)
  const tag = { rock: 0, talus: 0, rim: 0, fill: 0, crev: 0, apron: 0, fall: 0, bare: 0, idist: -1e5, rockN: NaN, maskN: NaN, dune: 0, wk: 0, lift: 0 };
  let calls = 0;                 // height samples worked out so far: the unit the terrain's cost is counted in
  function butteH(dx, dz, b) {
    const u = (dx * b.c + dz * b.s) / b.el, v = -dx * b.s + dz * b.c;
    const dd = hypot(u, v), d = dd / b.r;
    if (d > 2.6) return 0;
    const ang = atan2(v, u), st = b.st;
    // A lobed outline, different for every butte, with buttresses and gullies down its sides.
    let ro = 1 + 0.17 * sin(2 * ang + b.p1) + 0.11 * sin(3 * ang + b.p2) + 0.07 * sin(5 * ang + b.p3) + 0.045 * sin(9 * ang + 2 * b.p1)
      + 0.03 * sin(17 * ang + 3 * b.p2) + 0.07 * nB((b.x + dx) / 27, (b.z + dz) / 27);
    // +1 on the side the butte leans, dips or has fallen toward.
    const ca = dd > 1e-6 ? (u * b.dc + v * b.ds) / dd : 0;
    if (st.lobe) ro += st.lobe * (2 * ca * ca - 1);
    if (st.gul) {
      // Alcoves: narrow bites out of the edge, unevenly spaced.
      const g = 0.5 + 0.5 * cos(st.gul[0] * ang + b.p2 + 0.7 * sin(2 * ang + b.p1)), g2 = g * g;
      ro -= st.gul[1] * g2 * g2 * g2;
    }
    const q = d / ro;
    const toe = 0.86 + 0.6 * b.h / b.r;                  // talus runs out at about 30 degrees
    if (q >= toe) return 0;
    // (No side at the very middle: everything that turns with the bearing fades out there.)
    const fall = st.fall ? smooth(cos(st.fall[0]), cos(st.fall[0] * 0.5), ca) * smooth(0.02, 0.3, q) : 0;
    const T = st.tiers, nT = T.length;
    let sum = 0;
    for (let k = 0; k < nT; k++) {
      const t = T[k];
      let top = t[0], bot = t[1], qk = q;
      if (st.lean) qk -= st.lean * (nT - k) * ca;
      // Where the side has come down the wall stands further back and lies as a ramp of rubble.
      if (fall > 0) { top -= st.fall[1] * fall; bot += 0.2 * fall; }
      let part = t[2] * smooth(bot, top, qk);
      if (k === 0) {
        if (st.tilt) part *= 1 - st.tilt * clamp(0.5 + 0.5 * q * ca / t[0], 0, 1);
        if (st.knob) part *= 1 + st.knob * (2 * smooth(-0.15, 0.3, nB((b.x + dx) / 21 + 5, (b.z + dz) / 21 - 3)) - 1);
      } else part *= 1 - 0.06 * q * q;
      sum += part;
    }
    const qb = T[nT - 1][1];
    const t = clamp((toe - q) / (toe - (qb - 0.08)), 0, 1);
    sum += st.tal * pow(t, st.tpow - 0.35 * fall);
    const rockW = smooth(qb + 0.05, qb - 0.03, q) * (1 - 0.8 * fall);
    if (rockW > tag.rock) tag.rock = rockW;
    const tl = Math.max(Math.min(1, t * 1.6) * (1 - rockW), fall * smooth(toe, qb, q));
    if (tl > tag.talus) tag.talus = tl;
    return b.h * sum;
  }
  /** Scattered small buttes away from the hand-placed ones: one cell of a 1300 m grid may hold one. */
  const BC = 1300, wild = new Map();
  function wildCell(gx, gz) {
    const k = (gx + 512) * 1024 + gz + 512;
    let b = wild.get(k);
    if (b !== undefined) return b;
    b = null;
    const h = hash(gx, gz, 311);
    if (u01(h, 1) <= (polar ? 0.5 : 0.3)) {
      const x = (gx + 0.25 + 0.5 * u01(h, 2)) * BC, z = (gz + 0.25 + 0.5 * u01(h, 3)) * BC, r = 35 + 75 * pow(u01(h, 4), 1.5), rot = u01(h, 5) * 3.14;
      if (hypot(x, z) >= 1500 && flatAt(x, z) === 0 && !(polar && iceDist(x, z) > -350)) {
        const dir = u01(h, 12) * 6.283;
        b = { x, z, r, h: r * (0.35 + 0.35 * u01(h, 6)), el: 1 + 0.9 * u01(h, 7), c: cos(rot), s: sin(rot), p1: u01(h, 8) * 6.283, p2: u01(h, 9) * 6.283, p3: u01(h, 10) * 6.283,
          st: STYLES[WILD_STYLES[Math.floor(u01(h, 11) * WILD_STYLES.length)]], dc: cos(dir), ds: sin(dir) };
        // A spire is tall for its foot; a table is not.
        if (b.st === STYLES.spire) b.h = Math.min(b.h * 1.5, b.r * 0.95);
        { const rb = reachOf(b); b.reach2 = rb * rb; }
      }
    }
    if (wild.size > 4000) wild.clear();
    wild.set(k, b);
    return b;
  }
  function wildButtes(x, z) {
    let v = 0;
    const gx = Math.floor(x / BC - 0.5), gz = Math.floor(z / BC - 0.5);
    for (let j = 0; j <= 1; j++) for (let i = 0; i <= 1; i++) {
      const b = wildCell(gx + i, gz + j);
      if (!b) continue;
      const dx = x - b.x, dz = z - b.z;
      if (dx * dx + dz * dz < b.reach2) v += butteH(dx, dz, b);
    }
    return v;
  }
  /** Like flatAt but reaching 450 m further out: cliffs bend away from building ground instead of being cut by it. */
  function flatWide(x, z) {
    let w = 0;
    for (let k = 0; k < flats.length; k++) {
      const f = flats[k], u = Math.abs(x - f.x) - f.hx, v = Math.abs(z - f.z) - f.hz;
      const d = hypot(Math.max(u, 0), Math.max(v, 0));
      if (d < 450) w = Math.max(w, smooth(450, 0, d));
    }
    return w;
  }
  /**
   * Mesa country: cliff bands along the contours of a broad noise, in districts,
   * with a second tier in the heart of each. Only where the real data is coarse.
   */
  function plateau(x, z, w) {
    const reg = nA(x / 2700 + 5.5, z / 2700 - 2.5);
    const wr = w * smooth(-0.2, 0.3, reg);
    if (wr <= 0) return 0;
    const P = nB(x / 1500 + 11.3, z / 1500 - 4.1) + 0.34 * nC(x / 430 - 7, z / 430 + 2) + 0.1 * nC(x / 120, z / 120) - (flats.length ? 1.4 * flatWide(x, z) : 0);
    const a = smooth(0.1, 0.155, P), b = smooth(0.42, 0.475, P) * smooth(0.05, 0.45, reg);
    // Rock on the risers, fading to nothing at their top and foot.
    const face = wr * Math.min(1, 5 * Math.max(a * (1 - a), b * (1 - b)));
    if (face > tag.rock) tag.rock = face;
    return wr * (44 * a + 36 * b);
  }
  /** Height added by landmarks at (x, z). idist = iceDist there. */
  function formAt(x, z, idist) {
    if (idist > 120) return 0;
    let v = 0;
    for (let k = 0; k < buttes.length; k++) {
      const b = buttes[k], dx = x - b.x, dz = z - b.z;
      if (dx * dx + dz * dz < b.reach * b.reach) v += butteH(dx, dz, b);
    }
    v += wildButtes(x, z);
    let pw;
    if (polar) pw = idist > -200 ? 0 : smooth(200, 700, -idist) * smooth(900, 1500, hypot(x, z));
    else { const out = Math.max(Math.abs(x), Math.abs(z)); pw = detail ? smooth(dLim - 1500, dLim, out) : 1; }
    if (pw > 0) v += plateau(x, z, pw);
    return v;
  }
  /** The broad shape the ledges are cut into: the data plus the landmarks. */
  const broad = (x, z) => macro(x, z) + formAt(x, z, ice ? iceDist(x, z) : -1e5);
  // How steep the broad shape is, on a 16 m grid in 256 m tiles, built when first
  // asked for (about a millisecond each: small enough to fall inside a frame).
  // Ledges are cut where it is steep. Most ground never needs more than the lookup.
  const ST = 16, SN = 16, SG = SN + 3, steepTiles = new Map();
  function steepTile(tx, tz) {
    const k = (tx + 4096) * 8192 + tz + 4096;
    let t = steepTiles.get(k);
    if (t) return t;
    const r0 = tag.rock, r1 = tag.talus;
    const g = new Float32Array(SG * SG);
    for (let j = -1; j <= SN + 1; j++) for (let i = -1; i <= SN + 1; i++) g[(j + 1) * SG + i + 1] = broad((tx * SN + i) * ST, (tz * SN + j) * ST);
    const s = new Float32Array((SN + 1) * (SN + 1));
    for (let j = 0; j <= SN; j++) for (let i = 0; i <= SN; i++) {
      const o = (j + 1) * SG + i + 1;
      s[j * (SN + 1) + i] = hypot(g[o + 1] - g[o - 1], g[o + SG] - g[o - SG]) / (2 * ST);
    }
    t = { s };
    if (steepTiles.size >= 600) { let n = 0; for (const kk of steepTiles.keys()) { steepTiles.delete(kk); if (++n >= 150) break; } }
    steepTiles.set(k, t);
    tag.rock = r0; tag.talus = r1;
    return t;
  }
  function steepAt(x, z) {
    const fx = x / ST, fz = z / ST, ix = Math.floor(fx), iz = Math.floor(fz), tx = Math.floor(ix / SN), tz = Math.floor(iz / SN);
    const t = steepTile(tx, tz).s, lx = ix - tx * SN, lz = iz - tz * SN, o = lz * (SN + 1) + lx, ax = fx - ix, az = fz - iz;
    return (t[o] * (1 - ax) + t[o + 1] * ax) * (1 - az) + (t[o + SN + 1] * (1 - ax) + t[o + SN + 2] * ax) * az;
  }
  /**
   * Makes sure the steepness tiles under a box exist, building at most one.
   * Returns true when all are there. Lets a patch build lay them in between
   * its own slices instead of meeting one (a millisecond) in the middle of a row.
   */
  function steepReady(x0, z0, x1, z1) {
    const w = ST * SN;
    for (let tz = Math.floor(z0 / w); tz <= Math.floor(z1 / w); tz++) for (let tx = Math.floor(x0 / w); tx <= Math.floor(x1 / w); tx++) {
      if (!steepTiles.has((tx + 4096) * 8192 + tz + 4096)) { steepTile(tx, tz); return false; }
    }
    return true;
  }
  const scarpH = (x, z) => (cfg.scarp || 0) * (1 + 0.3 * nC(x / 1100 + 3, z / 1100)) * (0.32 + 0.68 * smooth(-0.6, -0.2, nC(x / 2100 - 5, z / 2100 + 9)));

  /**
   * How far (x, z) lies outside the ground kept as it is for the base, in
   * metres; negative inside it. The ice cliff stands back by this much: round
   * the base it forms a bay, and its face, the rubble at its foot and the
   * cracks behind its lip all stay off the worked ground and the placements
   * the layout lists (KEEP is more than the rubble reaches). With no layout
   * nothing is kept and the cliff stands where the ice ends.
   */
  const KEEP = 46;
  function keepDist(x, z) {
    if (!works) return 1e5;
    const d = works.keep(x, z);
    if (d >= 400) return 1e5;
    // (The wall of the bay wanders a little: it is ice, not a kerb.)
    return d - KEEP - 16 * (0.5 + 0.5 * nC(x / 85 + 2.7, z / 85 - 5.1));
  }

  /**
   * Height at (x, z) as drawn on a grid of cell cf; cf -> 0 is the full surface.
   * Also leaves in `tag` what the ground there is made of.
   */
  function H(x, z, cf) {
    calls++;
    let f = macro(x, z);
    const m = f;
    // (Round 2 let its new relief in over a ring round the origin; it is everywhere now. The names stay
    // so that the arithmetic, and with it every bit of the ground beyond that ring, stays as it was.)
    const nw = 1, pad = 1;
    const idist = ice ? iceDist(x, z) : -1e5;
    const iw = ice ? smooth(-8, 8, idist) : 0;
    const out = Math.max(Math.abs(x), Math.abs(z));
    const dW = detail ? smooth(dLim, dLim - 1800, out) : 0;
    const rough = 0.6 + 0.55 * nA(x / 1100 + 40, z / 1100 - 40);
    tag.rock = tag.talus = tag.rim = tag.fill = tag.crev = tag.apron = tag.fall = tag.bare = tag.dune = 0;
    tag.idist = idist; tag.rockN = NaN; tag.maskN = NaN;
    const fl = flats.length ? flatAt(x, z) : 0;

    // Landmarks first: the ledges below are cut into them too.
    let form = 0;
    const fwF = lw(FORM_LAM, cf);
    if (fwF > 0) {
      form = formAt(x, z, idist);
      if (form !== 0) f += form * fwF;
    }
    // The ice cliff, the rubble at its foot and the cracks behind its lip. It
    // stands 50 m above the dome the data holds, and that lift is let down again
    // over the first few kilometres inland: there is no step anywhere on the ice.
    // (It comes as near the base as the base's own ground allows: see keepDist.)
    const fwC = polar ? lw(FORM_LAM, cf) : 0;
    const kd = fwC > 0 && idist > -120 && idist < 3600 ? keepDist(x, z) : -1e5;
    if (kd > -60) {
      const Hs = scarpH(x, z) * smooth(3500, 900, idist);
      if (Hs > 0) {
        // The face starts at the true edge on every grid: it must not creep as the level of detail changes.
        const off = 0;
        let e = idist, W = 15, fall = 0;
        if (idist < 260 + 2 * off) {
          // A glacier front, not a wall: blocks that stand forward or back of their
          // neighbours, slots between some of them, and stretches that have come down.
          // 3504 blocks of about 52 m go once round the dome, so the count closes on itself.
          const wD = lw(10, cf);
          fall = smooth(0.28, 0.52, nE(x / 460 + 17.3, z / 460 + 3.3));
          let back = 5;
          if (wD > 0) {
            const u = atan2(x - icx, -(z - icz)) * (3504 / 6.283185307179586) + 0.35 * nD(x / 400, z / 400), i = Math.floor(u), fr = u - i;
            const i0 = ((i % 3504) + 3504) % 3504, i1 = (i0 + 1) % 3504;
            const h0 = hash(i0, 3, 71), h1 = hash(i1, 3, 71);
            const s0 = u01(h0, 1) < 0.3 ? 0 : 13 * u01(h0, 2), s1 = u01(h1, 1) < 0.3 ? 0 : 13 * u01(h1, 2);
            let fine = s0 + (s1 - s0) * smooth(0.93, 1, fr);
            const hj = hash(fr < 0.5 ? i0 : i1, 5, 71);
            if (u01(hj, 1) < 0.55) {
              const wn = 1.4 + 2.2 * u01(hj, 3);
              fine += (10 + 28 * u01(hj, 2)) * (1 - smooth(wn * 0.5, wn, Math.min(fr, 1 - fr) * 52));
            }
            back += (fine - 5) * wD;
          }
          e = idist - back - 10 * fall;
          W = 15 + 60 * fall;
        }
        // Round the base the front stands back from the ice edge, behind the kept ground.
        if (kd < e) e = kd;
        const face = smooth(off, off + W, e);
        const Ha = 0.24 * Hs, t = clamp(1 + (e - off - 2) / (Ha / 0.42), 0, 1);
        let v = Hs * face + Ha * pow(t, 1.4) * (1 - face);
        // The fallen stretches are heaps of blocks, not a clean ramp.
        if (fall > 0 && cf < 5) v += fall * Hs * 0.09 * nB(x / 8 + 3, z / 8) * 4 * face * (1 - face) * lw(10, cf);
        // Stays in the mesh as far as the buttes: it is the skyline of the site.
        f += v * fwC;
        if (e < off + 3) tag.apron = t;
        tag.fall = fall * Math.min(1, 4 * face * (1 - face) + 0.6 * t * (1 - face));
        tag.crev = smooth(4, 30, e) * smooth(560, 200, idist) * Math.min(1, Hs / 30);
        if (cf < 4 && tag.crev > 0) {
          // Crevasses: slots that run along the edge, each a little off line, in broken lengths.
          const u = (idist + 20 * nD(x / 260 + 5, z / 260)) / 36, i = Math.floor(u), fr = (u - i - 0.5) * 36;
          const hh = hash(i, 0, 71);
          const there = smooth(-0.3, 0.15, nE(x / 210 + i * 7.7, z / 210 + i * 3.1));
          const wid = 1.6 + 3.2 * u01(hh, 1);
          f -= there * tag.crev * (5 + 6 * u01(hh, 2)) * (1 - smooth(wid * 0.35, wid, Math.abs(fr))) * lw(8, cf);
        }
      }
    }

    let big = 0;                             // relief of 40 m and up, at full detail
    for (let k = 0; k < OCT.length; k++) {
      const lam = OCT[k], wf = lw(lam, cf);
      if (wf === 0) break;
      let a = AMP[k] * (molaGap[k] * (1 - dW) + ctxGap[k] * dW);
      if (a === 0) continue;
      if (lam <= 20) a *= rough;
      if (iw > 0) a *= 1 - 0.45 * iw;
      if (fl > 0 && lam >= 40) a *= 1 - 0.6 * fl;
      const v = a * nA(x / lam + OFF[k], z / lam - OFF[k]);
      if (k < BIG) big += v;
      f += v * wf;
    }

    // Ledges. Where the broad shape is steep, redistribute the slope between the
    // column's hard and soft layers. Only the finer levels carry it.
    const lwF = iw < 1 ? lw(LEDGE_LAM, cf) : 0;
    if (lwF > 0) {
      const s = steepAt(x, z);
      const tw = s <= 0.2 ? 0 : smooth(0.2, 0.42, s) * (1 - iw) * (1 - fl);
      if (tw > 0) {
        const yy = m + form + big + phase + bedShift(x, z);
        f += (ledge(yy) - yy) * tw * lwF;
        tag.rock = Math.max(tag.rock, smooth(0.3, 0.5, s));
      }
    }

    // Broad swells and troughs on the ice surface, the dome's own texture.
    if (iw > 0) {
      const lam = 420, wf = lw(lam, cf);
      if (wf > 0) f -= iw * 2.2 * Math.abs(nD(x / lam + 3.1, z / (lam * 0.45) - 1.7)) * wf;
    }

    // Outcrop: where bedrock shows, it breaks into low steps.
    if (cf < 2.5 && iw < 1) {
      const rockN = 0.65 * nB(x / 70 + 31, z / 70 - 17) + 0.35 * nB(x / 17, z / 17);
      tag.rockN = rockN;
      const rT = smooth(0.38, 0.72, rockN) * (1 - iw) * (1 - fl);
      if (rT > 0) {
        const u = 2.3 * nB(x / 55 + 3, z / 55 - 8) + 0.45 * nB(x / 13, z / 13 + 4), i = Math.floor(u);
        f += (i + smooth(0.4, 0.6, u - i) - u) * 0.85 * rT * lw(5, cf);
      }
    }

    // Craters. Fewer on the young ice.
    const cw = 1 - 0.85 * iw;
    if (cw > 0) {
      for (let p = 0; p < 4; p++) {
        if (lw(2 * C_MAX[p], cf) === 0) break;
        const cs = C_CS[p], nc = craterBlock(p, Math.floor(x / cs), Math.floor(z / cs));
        for (let q = 0; q < nc; q++) {
          const o = (p * 9 + q) * CF;
          const rr = cbD[o + 1], dx = x - cbD[o + 2], dz = z - cbD[o + 3], d2 = dx * dx + dz * dz;
          if (d2 > 3.61 * rr * rr) continue;
          const wc = lw(2 * rr, cf);
          if (wc === 0) continue;
          const s = Math.sqrt(d2) / rr;
          const depth = rr * cbD[o + 4] * (0.6 + 0.4 * rough);
          const rim = depth * 0.28;
          // Round 1 shape: a bowl and a soft rim. Kept as it was near the base.
          let v = 0;
          if (s < 1) v = (depth + rim) * s * s - depth;
          else if (s < 1.6) { const t = (1.6 - s) / 0.6; v = rim * t * t; }
          if (nw > 0) {
            // Round 2 shape: young craters have a steep inner wall, a crest and a lumpy
            // blanket of ejecta; old ones are shallower with a flat, dust-filled floor.
            const young = cbD[o + 5], keep = rr > 12 ? 1 - fl : 1;
            const dp = depth * (0.7 + 0.6 * young);
            let rm = dp * (0.2 + 0.24 * young), se = s, worn = 1, bench = 0, dw = dp, lee = 0.5;
            if (rr > 2.5 && s > 0.2) {
              // No rim is a ring. The outline wobbles, the crest stands high along some
              // of its length and low along the rest, old rims are breached where a
              // wall has gone, and one side has slumped into a bench.
              const th = atan2(dz, dx), p1 = cbD[o + 6], p2 = cbD[o + 7];
              const wob = 0.11 * sin(2 * th + p1) + 0.07 * sin(3 * th + p2) + 0.05 * sin(5 * th + 2.3 * p1);
              se = s / (1 + wob * smooth(0.2, 0.6, s) * smooth(1.75, 1.3, s));
              worn = 0.72 + 0.5 * sin(th + p2) * sin(2 * th + 1.7 * p1) + 0.3 * sin(4 * th + 2.1 * p2) + 0.2 * sin(7 * th + p1);
              const gap = smooth(0.8, 0.96, cos(th - p1)) * (1 - 0.75 * young);
              const gap2 = young < 0.45 ? smooth(0.88, 0.98, cos(th - p1 - 2.3 - p2 * 0.3)) : 0;
              // (All of it fades in from the middle of the bowl, where there is no bearing to speak of.)
              worn = 1 + (clamp(worn, 0.12, 1.45) * (1 - 0.92 * Math.max(gap, gap2)) - 1) * smooth(0.2, 0.55, s);
              bench = smooth(0.55, 0.9, cos(th - p2 - 1.1)) * 0.2;
              rm *= worn;
              // Where the rim is breached the wall below it has gone too: half as steep there.
              dw = dp * (1 - 0.55 * Math.max(gap, gap2) * smooth(0.2, 0.55, s));
              // 1 on the side the wind blows toward: dust settles there and is swept off the other.
              lee = 0.5 + 0.5 * (dx * windX + dz * windZ) / (s * rr);
            }
            let n2;
            if (se < 1) {
              const bowl = (dw + rm) * pow(se, 2 + 1.6 * young) - dw;
              n2 = Math.max(bowl, -dp * (0.55 + 0.45 * young));
              if (bench > 0) n2 += dp * bench * smooth(0.5, 0.68, se) * smooth(0.97, 0.8, se);
            } else {
              const t = Math.max(0, 1 - (se - 1) / 0.9);
              n2 = rm * pow(t, 2.6) * (1 + (rr > 2 ? 0.45 * smooth(1, 1.18, se) * nB(dx / (rr * 0.33) + cbD[o + 2], dz / (rr * 0.33)) : 0));
            }
            v += (n2 * keep - v) * nw;
            if (rr > 2.5) {
              const band = smooth(0.72, 0.96, se) * (1 - smooth(1.02, 1.5, se)), wk = Math.min(1, worn);
              tag.rim = Math.max(tag.rim, nw * keep * (0.35 + 0.65 * young) * wk * Math.max(band, 0.45 * (1 - smooth(1, 1.9, se)) * (se > 1 ? 1 : 0)));
              tag.rock = Math.max(tag.rock, nw * keep * young * band * wk);
              if (se < 0.62) tag.fill = Math.max(tag.fill, nw * keep * (1 - young) * (1 - smooth(0.35, 0.62, se)));
              // A crater is not painted in rings: bare on the windward side, a crescent of dust banked against the lee wall.
              if (s > 0.2 && se < 1.9) {
                const zone = nw * keep * smooth(0.2, 0.5, s);
                tag.bare = Math.max(tag.bare, zone * (1 - smooth(1.3, 1.9, se)) * smooth(0.35, 0.8, 1 - lee));
                tag.fill = Math.max(tag.fill, zone * 0.85 * smooth(0.55, 0.95, lee) * smooth(0.45, 0.7, se) * (1 - smooth(0.95, 1.25, se)));
              }
            }
          }
          f += v * cw * wc;
        }
      }
    }

    if (!polar) {
      const maskN = nE(x / 260 - 50, z / 260 + 80);
      tag.maskN = maskN;
      const mask = smooth(0.05, 0.45, maskN);
      // Dunes: sharp-crested ridges across the wind, where the dust lies deep.
      if (nw > 0 && cf < 6.5 && mask > 0.3) {
        const k = smooth(0.3, 0.75, mask) * nw * (1 - tag.rock);
        tag.dune = k;
        const ph = (x * 0.866 + z * 0.5) / 27 + 1.1 * nD(x / 190 + 9, z / 190);
        const ridge = 1 - Math.abs(sin(ph * Math.PI));
        f += k * 1.15 * (pow(ridge, 1.7) - 0.37) * (0.6 + 0.4 * nB(x / 140, z / 140 + 20)) * lw(27, cf);
      }
      // Wind ripples in the dusty patches of the crater floor.
      if (cf < 1.2) {
        const mk = mask * (0.35 + 0.65 * pad);
        if (mk > 0) {
          const ph = (x * 0.866 + z * 0.5) / 4.6 + 1.6 * nD(x / 37, z / 37);
          const s = sin(ph * 6.2832);
          f += mk * 0.11 * (s + 0.28 * sin(ph * 12.566 + 1)) * (0.8 + 0.2 * rough) * lw(4.6, cf);
        }
      }
    } else if (cf < 1.6) {
      // Thermal contraction polygons: shallow troughs on a ~14 m net, on ice and ground.
      const cs = 14, gx = Math.floor(x / cs), gz = Math.floor(z / cs);
      let d1 = 1e9, d2 = 1e9;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        const h = hash(gx + i, gz + j, 99);
        const px = (gx + i + 0.15 + 0.7 * u01(h, 1)) * cs, pz = (gz + j + 0.15 + 0.7 * u01(h, 2)) * cs;
        const d = (x - px) * (x - px) + (z - pz) * (z - pz);
        if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
      }
      const e = Math.sqrt(d2) - Math.sqrt(d1);         // about twice the distance to the trough line
      f += -(0.2 - 0.08 * iw) * (1 - smooth(0, 4, e)) * (0.5 + 0.5 * pad) * lw(3, cf);
    }
    if (works) f = works.apply(x, z, cf, f, tag);
    else { tag.wk = 0; tag.lift = 0; }
    return f;
  }

  /**
   * 0 dust .. 1 regolith .. 2 rock, from slope (deg), patchiness and what H()
   * last tagged at this spot (pass t = null to ignore the tags).
   */
  function soilAt(x, z, slope, t = null) {
    const nw = 1;
    const rockN = t && t.rockN === t.rockN ? t.rockN : 0.65 * nB(x / 70 + 31, z / 70 - 17) + 0.35 * nB(x / 17, z / 17);
    // Round 1 called anything over 26 degrees rock. Talus stands at 30: away from the base only faces count.
    let sT = smooth(14 + 14 * nw, 26 + 12 * nw, slope);
    if (t) sT *= 1 - Math.max(t.apron, 0.8 * t.talus);
    const rT = smooth(0.38, 0.72, rockN);
    let rock = Math.max(sT, rT);
    const maskN = t && t.maskN === t.maskN ? t.maskN : nE(x / 260 - 50, z / 260 + 80);
    let dust = 0.85 * smooth(-0.2, 0.5, maskN + 0.25 * nB(x / 45, z / 45 + 7)) * (1 - smooth(4, 11, slope));
    if (t) {
      rock = Math.max(rock, t.rock, 0.42 * t.talus, 0.45 * t.apron, 0.4 * t.rim);
      dust = Math.max(dust * (1 - 0.85 * (t.bare || 0)), t.fill) * (1 - 0.8 * Math.max(t.talus, t.apron));
    }
    return 1 + rock - dust * (1 - rock);
  }

  /**
   * 0..1: how near the surface the ground ice lies off the dome (Korolev only).
   * Above a half the ground is ice-cemented and a blade does not cut it: hard up
   * to the ice edge, in patches on the plain beyond. The ground kept for
   * building and the ground round the first base are left diggable.
   */
  function cementAt(x, z, idist) {
    if (!polar || !ice) return 0;
    const open = 1;
    const near = smooth(700, 150, -idist);
    const patch = smooth(0.25, 0.55, nA(x / 900 + 71.5, z / 900 - 13.5) + 0.3 * nB(x / 160 - 9.5, z / 160 + 40.5));
    return Math.max(near, 0.8 * patch) * open * (1 - (flats.length ? flatWide(x, z) : 0));
  }

  /** Slope of the ground in degrees, over two metres, on the half-metre surface. */
  function slopeDeg(x, z) {
    const e = 1.0;
    const hx = (H(x + e, z, 0.5) - H(x - e, z, 0.5)) / (2 * e), hz = (H(x, z + e, 0.5) - H(x, z - e, 0.5)) / (2 * e);
    return atan(hypot(hx, hz)) * 180 / Math.PI;
  }

  /** Height of hand-placed landmark i alone at (x, z); for tools that measure its footprint. */
  const landmarkAt = (i, x, z) => butteH(x - buttes[i].x, z - buttes[i].z, buttes[i]);
  return { H, macro, iceAt, iceLook, iceDist, soilAt, slopeDeg, cementAt, flatAt, broad, steepAt, steepReady, landmarkAt, tag, polar, cfg, column, phase, dataLim, E0, works, buttes, dLim, dBlend, get calls() { return calls; } };
}
