// The random numbers and the noise under the height model. Both are whole
// arithmetic: the same bits in every engine.
//
// noise2D is the 2D function of simplex-noise 4.0.3 (Copyright (c) 2024 Jonas
// Wagner, MIT; after Stefan Gustavson and Peter Eastman), copied here so that
// a change of that package can never move the ground. The terrain's first
// rounds were drawn with that package: these give the same numbers.

/** A stream of numbers in [0, 1) from a 32-bit seed. */
export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SQRT3 = Math.sqrt(3.0);
const F2 = 0.5 * (SQRT3 - 1.0);
const G2 = (3.0 - SQRT3) / 6.0;
const GRAD2 = new Float64Array([1, 1, -1, 1, 1, -1, -1, -1, 1, 0, -1, 0, 1, 0, -1, 0, 0, 1, 0, -1, 0, 1, 0, -1]);

function permutation(random) {
  const p = new Uint8Array(512);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 0; i < 255; i++) {
    const r = i + ~~(random() * (256 - i));
    const aux = p[i];
    p[i] = p[r];
    p[r] = aux;
  }
  for (let i = 256; i < 512; i++) p[i] = p[i - 256];
  return p;
}

/** A noise function of (x, y) in [-1, 1], drawn from `random`. */
export function createNoise2D(random) {
  const perm = permutation(random);
  const gx = new Float64Array(512), gy = new Float64Array(512);
  for (let i = 0; i < 512; i++) { gx[i] = GRAD2[(perm[i] % 12) * 2]; gy[i] = GRAD2[(perm[i] % 12) * 2 + 1]; }
  return function noise2D(x, y) {
    let n0 = 0, n1 = 0, n2 = 0;
    const s = (x + y) * F2;
    const i = Math.floor(x + s) | 0, j = Math.floor(y + s) | 0;
    const t = (i + j) * G2;
    const X0 = i - t, Y0 = j - t;
    const x0 = x - X0, y0 = y - Y0;
    let i1, j1;
    if (x0 > y0) { i1 = 1; j1 = 0; } else { i1 = 0; j1 = 1; }
    const x1 = x0 - i1 + G2, y1 = y0 - j1 + G2;
    const x2 = x0 - 1.0 + 2.0 * G2, y2 = y0 - 1.0 + 2.0 * G2;
    const ii = i & 255, jj = j & 255;
    let t0 = 0.5 - x0 * x0 - y0 * y0;
    if (t0 >= 0) { const g = ii + perm[jj]; t0 *= t0; n0 = t0 * t0 * (gx[g] * x0 + gy[g] * y0); }
    let t1 = 0.5 - x1 * x1 - y1 * y1;
    if (t1 >= 0) { const g = ii + i1 + perm[jj + j1]; t1 *= t1; n1 = t1 * t1 * (gx[g] * x1 + gy[g] * y1); }
    let t2 = 0.5 - x2 * x2 - y2 * y2;
    if (t2 >= 0) { const g = ii + 1 + perm[jj + 1]; t2 *= t2; n2 = t2 * t2 * (gx[g] * x2 + gy[g] * y2); }
    return 70.0 * (n0 + n1 + n2);
  };
}
