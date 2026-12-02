// The transcendental functions the height model uses, written out in double
// arithmetic so that every JavaScript engine gives the same bits.
//
// The language fixes +, -, *, /, Math.sqrt, Math.floor, Math.abs, Math.fround
// and Math.imul to the last bit. It does not fix Math.sin, cos, atan2, pow or
// hypot: V8 answers the first two with one library, Firefox with another, and
// Math.pow with whatever the operating system ships. A height built on them
// would differ between the server and a browser. So the model calls these:
//
//   sin, cos      fdlibm's kernels and its pi/2 reduction, for |x| up to
//                 2^20 * pi/2 (about 1,647,000 rad; NaN beyond, and the model
//                 never comes near it)
//   atan, atan2   fdlibm
//   hypot         the sum V8 uses for two arguments: scale by the larger,
//                 square, add, root
//   pow           after Arm's optimized routines (log and exp by table, about
//                 half an ulp), the path that needs no fused multiply-add, with
//                 Dekker's split where the original masks bits; for finite
//                 x >= 0 and finite y. Anything else is NaN.
//
// Each is a pure sequence of the fixed operations above. The reading and
// writing of a double's two 32-bit halves is the only other thing used
// (through a typed array, with the byte order looked up once), and only off
// the common paths and once a call in pow: it is exact, but slow.
//
// fdlibm: Copyright (C) 1993-2004 by Sun Microsystems, Inc. All rights
// reserved. Permission to use, copy, modify, and distribute this software is
// freely granted, provided that this notice is preserved.
// Arm optimized routines: Copyright (c) 2018-2023 Arm Limited, MIT licence.
import { LN2_HI, LN2_LO, LOG_POLY, LOG_TAB, INV_LN2_N, NEG_LN2_HI_N, NEG_LN2_LO_N, EXP_POLY, EXP_TAIL, EXP_HI, EXP_LO } from './mathtables.js';

const F = new Float64Array(1), W = new Uint32Array(F.buffer);
F[0] = 1;
const HI = W[1] === 0x3ff00000 ? 1 : 0, LO = 1 - HI;

// ---------------------------------------------------------------------------
// hypot

export function hypot(a, b) {
  const x = Math.abs(a), y = Math.abs(b);
  if (x === Infinity || y === Infinity) return Infinity;
  if (x !== x || y !== y) return NaN;
  const max = x > y ? x : y;
  if (max === 0) return 0;
  const p = x / max, q = y / max;
  return Math.sqrt(p * p + q * q) * max;
}

// ---------------------------------------------------------------------------
// atan, atan2 (fdlibm s_atan.c, e_atan2.c)

const ATAN_HI0 = 4.63647609000806093515e-01, ATAN_HI1 = 7.85398163397448278999e-01, ATAN_HI2 = 9.82793723247329054082e-01, ATAN_HI3 = 1.57079632679489655800e+00;
const ATAN_LO0 = 2.26987774529616870924e-17, ATAN_LO1 = 3.06161699786838301793e-17, ATAN_LO2 = 1.39033110312309984516e-17, ATAN_LO3 = 6.12323399573676603587e-17;
const aT0 = 3.33333333333329318027e-01, aT1 = -1.99999999998764832476e-01, aT2 = 1.42857142725034663711e-01, aT3 = -1.11111104054623557880e-01,
  aT4 = 9.09088713343650656196e-02, aT5 = -7.69187620504482999495e-02, aT6 = 6.66107313738753120669e-02, aT7 = -5.83357013379057348645e-02,
  aT8 = 4.97687799461593236017e-02, aT9 = -3.65315727442169155270e-02, aT10 = 1.62858201153657823623e-02;
const TWO66 = 73786976294838206464, TWO_27 = 7.450580596923828125e-9, TWO58 = 288230376151711744, TWO_58 = 3.469446951953614e-18;

export function atan(x) {
  if (x !== x) return NaN;
  const neg = x < 0 || (x === 0 && 1 / x < 0);
  const ax = neg ? -x : x;
  if (ax >= TWO66) return neg ? -ATAN_HI3 - ATAN_LO3 : ATAN_HI3 + ATAN_LO3;
  let id, hi = 0, lo = 0;
  if (ax < 0.4375) {
    if (ax < TWO_27) return x;
    id = -1;
  } else {
    x = ax;
    if (ax < 1.1875) {
      if (ax < 0.6875) { id = 0; hi = ATAN_HI0; lo = ATAN_LO0; x = (2.0 * x - 1) / (2.0 + x); }
      else { id = 1; hi = ATAN_HI1; lo = ATAN_LO1; x = (x - 1) / (x + 1); }
    } else if (ax < 2.4375) { id = 2; hi = ATAN_HI2; lo = ATAN_LO2; x = (x - 1.5) / (1 + 1.5 * x); }
    else { id = 3; hi = ATAN_HI3; lo = ATAN_LO3; x = -1.0 / x; }
  }
  const z = x * x, w = z * z;
  const s1 = z * (aT0 + w * (aT2 + w * (aT4 + w * (aT6 + w * (aT8 + w * aT10)))));
  const s2 = w * (aT1 + w * (aT3 + w * (aT5 + w * (aT7 + w * aT9))));
  if (id < 0) return x - x * (s1 + s2);
  const r = hi - ((x * (s1 + s2) - lo) - x);
  return neg ? -r : r;
}

const PI = 3.1415926535897931160, PI_O_2 = 1.5707963267948965580, PI_O_4 = 7.8539816339744827900e-01, PI_LO = 1.2246467991473531772e-16;

export function atan2(y, x) {
  // The common case first: neither is zero and their ratio is nowhere near the ends of the range,
  // where fdlibm compares exponents. It then comes to atan(|y / x|) put in its quadrant.
  if (x !== 1) {
    const q = Math.abs(y / x);
    if (q > TWO_58 && q < TWO58) {
      const z = atan(q);
      return x > 0 ? (y > 0 ? z : -z) : (y > 0 ? PI - (z - PI_LO) : (z - PI_LO) - PI);
    }
  }
  if (x !== x || y !== y) return NaN;
  F[0] = x; const hx = W[HI] | 0, lx = W[LO];
  F[0] = y; const hy = W[HI] | 0, ly = W[LO];
  const ix = hx & 0x7fffffff, iy = hy & 0x7fffffff;
  if (hx === 0x3ff00000 && lx === 0) return atan(y);
  let m = ((hy >> 31) & 1) | ((hx >> 30) & 2);
  if ((iy | ly) === 0) return m < 2 ? y : m === 2 ? PI : -PI;
  if ((ix | lx) === 0) return hy < 0 ? -PI_O_2 : PI_O_2;
  if (ix === 0x7ff00000) {
    if (iy === 0x7ff00000) return m === 0 ? PI_O_4 : m === 1 ? -PI_O_4 : m === 2 ? 3.0 * PI_O_4 : -3.0 * PI_O_4;
    return m === 0 ? 0 : m === 1 ? -0 : m === 2 ? PI : -PI;
  }
  if (iy === 0x7ff00000) return hy < 0 ? -PI_O_2 : PI_O_2;
  const k = (iy - ix) >> 20;
  let z;
  if (k > 60) { z = PI_O_2 + 0.5 * PI_LO; m &= 1; }
  else if (hx < 0 && k < -60) z = 0;
  else z = atan(Math.abs(y / x));
  return m === 0 ? z : m === 1 ? -z : m === 2 ? PI - (z - PI_LO) : (z - PI_LO) - PI;
}

// ---------------------------------------------------------------------------
// sin, cos (fdlibm k_sin.c, k_cos.c, e_rem_pio2.c)
//
// fdlibm decides its cases on the upper half of a double's bits. Here the same
// decisions are made by comparing the number itself with the first double of
// each case (a comparison is exact, and a good deal faster than taking the
// number apart). dbl() makes those bounds, once.

function dbl(hi, lo) { W[HI] = hi; W[LO] = lo; return F[0]; }
const S1 = -1.66666666666666324348e-01, S2 = 8.33333333332248946124e-03, S3 = -1.98412698298579493134e-04, S4 = 2.75573137070700676789e-06,
  S5 = -2.50507602534068634195e-08, S6 = 1.58969099521155010221e-10;
const C1 = 4.16666666666666019037e-02, C2 = -1.38888888888741095749e-03, C3 = 2.48015872894767294178e-05, C4 = -2.75573143513906633035e-07,
  C5 = 2.08757232129817482790e-09, C6 = -1.13596475577881948265e-11;
const PIO4_TOP = dbl(0x3fe921fb, 0xffffffff);     // |x| up to here needs no reduction
const P3_BELOW = dbl(0x3fd33333, 0);              // cosine: |x| < 0.3
const P78_FROM = dbl(0x3fe90001, 0);              // cosine: |x| > 0.78125
const TWO21 = 2097152, TWO22 = 4194304, TWO_23 = 1 / 8388608, TWO_24 = 1 / 16777216;

/** cos(x + y) for |x| <= pi/4. */
function kCos(x, y) {
  const ax = x < 0 ? -x : x;
  if (ax < TWO_27) return 1;
  const z = x * x;
  const r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
  if (ax < P3_BELOW) return 1 - (0.5 * z - (z * r - x * y));
  // A quarter of |x| cut off after the upper half of its bits.
  const qx = ax >= P78_FROM ? 0.28125 : ax < 0.5 ? Math.floor(ax * TWO22) * TWO_24 : Math.floor(ax * TWO21) * TWO_23;
  const iz = 0.5 * z - qx, a = 1 - qx;
  return a - (iz - (z * r - x * y));
}

const NPIO2_HW = [
  0x3FF921FB, 0x400921FB, 0x4012D97C, 0x401921FB, 0x401F6A7A, 0x4022D97C, 0x4025FDBB, 0x402921FB, 0x402C463A, 0x402F6A7A, 0x4031475C, 0x4032D97C,
  0x40346B9C, 0x4035FDBB, 0x40378FDB, 0x403921FB, 0x403AB41B, 0x403C463A, 0x403DD85A, 0x403F6A7A, 0x40407E4C, 0x4041475C, 0x4042106C, 0x4042D97C,
  0x4043A28C, 0x40446B9C, 0x404534AC, 0x4045FDBB, 0x4046C6CB, 0x40478FDB, 0x404858EB, 0x404921FB];
// The doubles that share their upper half with n * pi/2: from NEAR_LO[n - 1] up to, not including, NEAR_HI[n - 1].
const NEAR_LO = Float64Array.from(NPIO2_HW, (h) => dbl(h, 0)), NEAR_HI = Float64Array.from(NPIO2_HW, (h) => dbl(h + 1, 0));
const PIO2_LO = dbl(0x3ff921fb, 0), PIO2_HI = dbl(0x3ff921fc, 0);
const THREE_PIO4 = dbl(0x4002d97c, 0), MEDIUM_END = dbl(0x413921fc, 0);
const INVPIO2 = 6.36619772367581382433e-01, PIO2_1 = 1.57079632673412561417e+00, PIO2_1T = 6.07710050650619224932e-11,
  PIO2_2 = 6.07710050630396597660e-11, PIO2_2T = 2.02226624879595063154e-21, PIO2_3 = 2.02226624871116645580e-21, PIO2_3T = 8.47842766036889956997e-32;

// 2^(e - 16) and 2^(e - 49) for e = 0..20: a remainder smaller than these beside an |x| in [2^e, 2^(e+1))
// has lost that many bits to cancellation (fdlibm compares the two exponents).
const LOST16 = Float64Array.from({ length: 21 }, (_, e) => dbl(0x3ff00000 + ((e - 16) << 20), 0));
const LOST49 = Float64Array.from({ length: 21 }, (_, e) => dbl(0x3ff00000 + ((e - 49) << 20), 0));

// sin and cos share this, written out in each so that little is called on the way (a number handed to
// a function the engine has not built into its caller is put on the heap first, and these run millions
// of times while a view is laid): x = n * pi/2 + (y0 + y1), |y0| <= pi/4, for pi/4 < |x| < 2^20 * pi/2.
// Then q = n mod 4 picks the kernel and the sign.

export function sin(x) {
  const ax = x < 0 ? -x : x;
  if (ax <= PIO4_TOP) {
    if (ax < TWO_27) return x;
    const z = x * x, v = z * x;
    return x + v * (S1 + z * (S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)))));
  }
  if (!(ax < MEDIUM_END)) return NaN;
  let n, y0, y1;
  if (ax < THREE_PIO4) {                          // n = 1
    let z = ax - PIO2_1;
    if (!(ax >= PIO2_LO && ax < PIO2_HI)) { y0 = z - PIO2_1T; y1 = (z - y0) - PIO2_1T; }
    else { z -= PIO2_2; y0 = z - PIO2_2T; y1 = (z - y0) - PIO2_2T; }   // next to pi/2: one more piece of it
    n = 1;
  } else {
    n = (ax * INVPIO2 + 0.5) | 0;
    let t = ax, r = t - n * PIO2_1, w = n * PIO2_1T;
    y0 = r - w;
    if (!(n < 32 && !(ax >= NEAR_LO[n - 1] && ax < NEAR_HI[n - 1]))) {
      const e = 31 - Math.clz32(ax | 0), a0 = y0 < 0 ? -y0 : y0;
      if (a0 < LOST16[e]) {                        // cancellation: take pi/2 to 118 bits
        t = r; w = n * PIO2_2; r = t - w;
        w = n * PIO2_2T - ((t - r) - w);
        y0 = r - w;
        if ((y0 < 0 ? -y0 : y0) < LOST49[e]) {     // and to 151
          t = r; w = n * PIO2_3; r = t - w;
          w = n * PIO2_3T - ((t - r) - w);
          y0 = r - w;
        }
      }
    }
    y1 = (r - y0) - w;
  }
  // (For a negative x: sin(-a) = -sin(a). fdlibm negates n, y0 and y1 instead, which comes to the same bits.)
  const q = n & 3;
  let v;
  if ((q & 1) === 0) {
    const a0 = y0 < 0 ? -y0 : y0;
    if (a0 < TWO_27) v = y0;
    else { const z = y0 * y0, u = z * y0, rr = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6))); v = y0 - ((z * (0.5 * y1 - u * rr) - y1) - u * S1); }
  } else v = kCos(y0, y1);
  if (q >= 2) v = -v;
  return x < 0 ? -v : v;
}

export function cos(x) {
  const ax = x < 0 ? -x : x;
  if (ax <= PIO4_TOP) return kCos(x, 0);
  if (!(ax < MEDIUM_END)) return NaN;
  let n, y0, y1;
  if (ax < THREE_PIO4) {
    let z = ax - PIO2_1;
    if (!(ax >= PIO2_LO && ax < PIO2_HI)) { y0 = z - PIO2_1T; y1 = (z - y0) - PIO2_1T; }
    else { z -= PIO2_2; y0 = z - PIO2_2T; y1 = (z - y0) - PIO2_2T; }
    n = 1;
  } else {
    n = (ax * INVPIO2 + 0.5) | 0;
    let t = ax, r = t - n * PIO2_1, w = n * PIO2_1T;
    y0 = r - w;
    if (!(n < 32 && !(ax >= NEAR_LO[n - 1] && ax < NEAR_HI[n - 1]))) {
      const e = 31 - Math.clz32(ax | 0), a0 = y0 < 0 ? -y0 : y0;
      if (a0 < LOST16[e]) {
        t = r; w = n * PIO2_2; r = t - w;
        w = n * PIO2_2T - ((t - r) - w);
        y0 = r - w;
        if ((y0 < 0 ? -y0 : y0) < LOST49[e]) {
          t = r; w = n * PIO2_3; r = t - w;
          w = n * PIO2_3T - ((t - r) - w);
          y0 = r - w;
        }
      }
    }
    y1 = (r - y0) - w;
  }
  // (cos(-a) = cos(a): the reduction of |x| serves both signs.)
  const q = n & 3;
  let v;
  if ((q & 1) === 0) v = kCos(y0, y1);
  else {
    const a0 = y0 < 0 ? -y0 : y0;
    if (a0 < TWO_27) v = y0;
    else { const z = y0 * y0, u = z * y0, rr = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6))); v = y0 - ((z * (0.5 * y1 - u * rr) - y1) - u * S1); }
  }
  return q === 0 || q === 3 ? v : -v;
}

// ---------------------------------------------------------------------------
// pow (after Arm optimized routines math/pow.c, without fused multiply-add)
//
// log(x) = k ln2 + log(c) + log1p(z/c - 1) to about 68 bits, as hi + lo; then
// y log(x) as ehi + elo; then exp by a table of 2^(i/128) and a short
// polynomial. Where the original takes numbers apart to split them (y and
// log(x) at 27 bits, z at 32) this splits them by arithmetic: z by rounding
// to a multiple of 2^-21 or 2^-20, exactly as the original; y and log(x) by
// Dekker's multiplication by 2^27 + 1, which keeps the nearest 26 bits where
// the original keeps the leading 26. Either way the products that must be
// exact are exact. So this is its own function, not Arm's to the bit.

const A0 = LOG_POLY[0], A1 = LOG_POLY[1], A2 = LOG_POLY[2], A3 = LOG_POLY[3], A4 = LOG_POLY[4], A5 = LOG_POLY[5], A6 = LOG_POLY[6];
const E2 = EXP_POLY[0], E3 = EXP_POLY[1], E4 = EXP_POLY[2], E5 = EXP_POLY[3];
const SHIFT = 6755399441055744;                 // 1.5 * 2^52
const TWO52 = 4503599627370496, TWO20 = 1048576, TWO_20 = 1 / 1048576, TWO_21 = 1 / 2097152, SPLIT = 134217729;
const TWO63 = 9223372036854775808, TWO_65 = 2.710505431213761e-20, TWO_54 = 5.551115123125783e-17;
// Powers of two from 2^-1074 to 2^1023: POW2[e + 1074].
const POW2 = new Float64Array(2098);
for (let e = 0, v = 1; e <= 1023; e++, v *= 2) POW2[e + 1074] = v;
for (let e = -1, v = 0.5; e >= -1074; e--, v /= 2) POW2[e + 1074] = v;
// 2^(i/128) as a double, i = 0..127 (the table holds its bits with i/128 taken off the exponent).
const EXP_SCALE = Float64Array.from(EXP_HI, (h, i) => dbl((h + (i << 13)) | 0, EXP_LO[i]));

export function pow(x, y) {
  if (y === 0) return 1;
  if (!(x >= 0) || x === Infinity || y !== y || y === Infinity || y === -Infinity) return NaN;
  if (x === 0) return y > 0 ? 0 : Infinity;
  if (x === 1) return 1;
  const ay = y < 0 ? -y : y;
  if (ay < TWO_65) return x > 1 ? 1 + y : 1 - y;
  if (ay >= TWO63) return (x > 1) === (y > 0) ? Infinity : 0;
  // The upper half of x's bits: which power of two, and which of the 128 parts of [0.707, 1.414).
  // A subnormal x is scaled up first and its power set back.
  let back = 0;
  if (x < 2.2250738585072014e-308) { x *= TWO52; back = 52; }
  F[0] = x;
  const th = ((W[HI] | 0) - 0x3fe69555) | 0;
  const i = (th >>> 13) & 127, kk = th >> 20, k = kk - back;
  const z = x * POW2[1074 - kk];
  const invc = LOG_TAB[3 * i], logc = LOG_TAB[3 * i + 1], logctail = LOG_TAB[3 * i + 2];
  // z split so that rhi, rlo and rhi * rhi are exact.
  const zhi = z < 1 ? Math.floor(z * TWO21 + 0.5) * TWO_21 : Math.floor(z * TWO20 + 0.5) * TWO_20, zlo = z - zhi;
  const rhi = zhi * invc - 1.0, rlo = zlo * invc, r = rhi + rlo;
  const t1 = k * LN2_HI + logc, t2 = t1 + r;
  const lo1 = k * LN2_LO + logctail, lo2 = t1 - t2 + r;
  const ar = A0 * r, ar2 = r * ar, ar3 = r * ar2;
  const arhi = A0 * rhi, arhi2 = rhi * arhi;
  const hi = t2 + arhi2;
  const lo3 = rlo * (ar + arhi), lo4 = t2 - hi + arhi2;
  const p = ar3 * (A1 + r * A2 + ar2 * (A3 + r * A4 + ar2 * (A5 + r * A6)));
  const lo = lo1 + lo2 + lo3 + lo4 + p;
  const lg = hi + lo, tail = hi - lg + lo;

  // y * log(x) as ehi + elo.
  let c = SPLIT * y;
  const yhi = c - (c - y), ylo = y - yhi;
  c = SPLIT * lg;
  const lhi = c - (c - lg), llo = lg - lhi + tail;
  const ehi = yhi * lhi, elo = ylo * lhi + y * llo;

  // exp(ehi + elo) = 2^(n/128) * exp(rr).
  const ae = ehi < 0 ? -ehi : ehi;
  if (ae < TWO_54) return 1.0 + ehi;
  if (ae >= 1024) return ehi < 0 ? 0 : Infinity;
  const zz = INV_LN2_N * ehi;
  let kd = zz + SHIFT;
  kd -= SHIFT;
  const ki = kd | 0, idx = ki & 127, e2 = ki >> 7;
  let rr = ehi + kd * NEG_LN2_HI_N + kd * NEG_LN2_LO_N;
  rr += elo;
  const r2 = rr * rr;
  const tmp = EXP_TAIL[idx] + rr + r2 * (E2 + rr * E3) + r2 * r2 * (E4 + rr * E5);
  if (ae < 512) {
    const scale = EXP_SCALE[idx] * POW2[e2 + 1074];
    return scale + scale * tmp;
  }
  // The result may leave the range of a double: the scale is built with its power pulled in, and put back after.
  if (ki >= 0) {
    const scale = EXP_SCALE[idx] * POW2[e2 - 1009 + 1074];
    return (scale + scale * tmp) * POW2[1009 + 1074];
  }
  const scale = EXP_SCALE[idx] * POW2[e2 + 1022 + 1074];
  let v = scale + scale * tmp;
  if (v < 1.0) {
    // Rounded once at the precision the subnormal result will have, not twice.
    let l = scale - v + scale * tmp;
    const h = 1.0 + v;
    l = 1.0 - h + v + l;
    v = (h + l) - 1.0;
  }
  return 2.2250738585072014e-308 * v;
}
