// The column of rock layers a site's cliffs are cut from. The height model
// cuts its ledges with it; the surface shader paints the same layers.
import { mulberry32 } from './noise.js';
import { sin } from './math.js';

export const COL_UNITS = 64;          // layers in a column
export const COL_UNIT_M = 2.5;        // thickness of one layer, m
export const COL_M = COL_UNITS * COL_UNIT_M;

/**
 * A column of rock layers: for each of COL_UNITS layers, how hard it is (0 soft
 * slope former .. 1 cliff former) and its tone (0 dark .. 1 pale).
 * The terrain uses the hardness to cut ledges; the shader paints the same layers.
 */
export function makeColumn(seed) {
  const rnd = mulberry32(seed);
  const hard = new Float32Array(COL_UNITS), tone = new Float32Array(COL_UNITS);
  let i = 0;
  while (i < COL_UNITS) {
    // A cliff-forming bed, one to four layers thick, then a softer run.
    const nh = 1 + Math.floor(rnd() * rnd() * 4.2), ns = 1 + Math.floor(rnd() * 4);
    const pale = rnd() < 0.55 ? 0.75 + 0.25 * rnd() : 0.45 + 0.2 * rnd();
    for (let k = 0; k < nh && i < COL_UNITS; k++, i++) { hard[i] = 0.8 + 0.2 * rnd(); tone[i] = pale; }
    const dark = 0.1 + 0.3 * rnd();
    for (let k = 0; k < ns && i < COL_UNITS; k++, i++) { hard[i] = 0.08 + 0.2 * rnd(); tone[i] = dark + 0.12 * rnd(); }
  }
  return { hard, tone };
}

/**
 * How far the beds lie above or below their level at (x, z), m: a gentle dip
 * and two long swells. The terrain cuts its ledges with it and the shader
 * paints with the same sum (its own sine, which need only look the same), so a
 * painted bed sits on its own ledge and neither runs dead level across the country.
 */
export const bedShift = (x, z) => 0.016 * (0.6 * x - 0.8 * z) + 2.3 * sin(x / 37 + z / 61) + 1.5 * sin(x / 23 - z / 29 + 1.3);

/**
 * Height remap that cuts a slope into the column's ledges: soft layers take
 * more of the horizontal run, hard ones less, so a uniform slope turns into
 * benches and risers at the heights where the shader paints the hard beds.
 * Returns fn(y) -> new y, with fn(y) - y periodic in COL_M and bounded.
 */
export function makeLedges(column, softRun = 1.7, hardRun = 0.2) {
  const K = COL_UNITS, w = new Float32Array(K);
  let sum = 0;
  for (let i = 0; i < K; i++) { w[i] = hardRun + (softRun - hardRun) * (1 - column.hard[i]); sum += w[i]; }
  // W(yNew) = run consumed up to yNew; we need its inverse.
  const cum = new Float32Array(K + 1);
  for (let i = 0; i < K; i++) cum[i + 1] = cum[i] + w[i] * K / sum;
  const M = 1024, inv = new Float32Array(M + 1);
  let k = 0;
  for (let j = 0; j <= M; j++) {
    const t = j / M * K;
    while (k < K - 1 && cum[k + 1] < t) k++;
    inv[j] = (k + (t - cum[k]) / Math.max(1e-6, cum[k + 1] - cum[k])) * COL_UNIT_M;
  }
  return (y) => {
    const q = y / COL_M, base = Math.floor(q), t = (q - base) * M, j = Math.min(M - 1, Math.floor(t));
    return base * COL_M + inv[j] + (inv[j + 1] - inv[j]) * (t - j);
  };
}
