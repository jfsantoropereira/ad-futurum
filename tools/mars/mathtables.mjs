#!/usr/bin/env node
// Writes shared/terrain/mathtables.js from the tables in Arm's optimized
// routines (math/pow_log_data.c and math/exp_data.c, MIT), which
// shared/terrain/math.js reads for its own pow().
//   node tools/mars/mathtables.mjs <dir holding pow_log_data.c and exp_data.c> [out file]
// The numbers are written as decimal literals that read back to the same
// double in every engine (shortest round-trip form).
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const dir = process.argv[2];
if (!dir) { console.error('usage: mathtables.mjs <dir> [out]'); process.exit(2); }
const out = process.argv[3] || new URL('../../shared/terrain/mathtables.js', import.meta.url).pathname;
const find = async (name) => { for (const n of [name, 'arm-' + name]) { try { return await readFile(path.join(dir, n), 'utf8'); } catch { /* next */ } } throw new Error('missing ' + name); };

/** A C99 hex float literal as a double, exactly: an integer mantissa scaled by a power of two. */
function hexFloat(s) {
  const m = /^([-+]?)0x([0-9a-f]+)(?:\.([0-9a-f]*))?p([-+]?\d+)$/i.exec(s.trim());
  if (!m) throw new Error('not a hex float: ' + s);
  let mant = BigInt('0x' + m[2] + (m[3] || '')), e = Number(m[4]) - 4 * (m[3] || '').length;
  if (mant >= 1n << 53n) throw new Error('mantissa too wide: ' + s);
  let v = Number(mant);
  for (; e > 0; e--) v *= 2;
  for (; e < 0; e++) v /= 2;
  return m[1] === '-' ? -v : v;
}
/** The lines of the #if/#elif branch whose condition contains `want`, inside the block that follows `start`. */
function branch(text, start, want) {
  const lines = text.slice(text.indexOf(start)).split('\n');
  const got = [];
  let on = false;
  for (const line of lines.slice(1)) {
    if (/^#(if|elif)/.test(line)) { if (on) break; on = line.replace(/\s+/g, ' ').includes(want); continue; }
    if (/^#endif/.test(line)) { if (on) break; continue; }
    if (on) got.push(line);
  }
  return got;
}

const logSrc = await find('pow_log_data.c'), expSrc = await find('exp_data.c');
const hf = (text, name) => hexFloat(new RegExp('\\.' + name + ' = ([^,*/ ]+)').exec(text)[1]);
const num = /[-+]?0x[0-9a-f.]+p[-+]?\d+/gi;

// log: ln2 in two parts, the polynomial (scaled as the source scales it), and 128 rows of 1/c, log(c), its tail.
const logPoly = branch(logSrc, '.poly = {', 'N == 128').filter((l) => !l.trim().startsWith('//')).map((l) => {
  const m = /^([-+]?0x[0-9a-f.]+p[-+]?\d+)(?: \* (-?\d+))?,$/i.exec(l.trim());
  return hexFloat(m[1]) * (m[2] ? Number(m[2]) : 1);
});
const logTab = [];
for (const l of branch(logSrc, '.tab = {', 'N == 128')) { if (!l.startsWith('A(')) continue; const v = l.match(num).map(hexFloat); logTab.push(v[0], v[1], v[2]); }
if (logPoly.length !== 7 || logTab.length !== 128 * 3) throw new Error('log table: unexpected size');

// exp: 128 pairs of 64-bit words (the tail of 2^(k/128) as a double, and the bits of 2^(k/128) less k/128 in the exponent).
const expPoly = branch(expSrc, '.poly = {', 'N == 128 && EXP_POLY_ORDER == 5 && !EXP_POLY_WIDE').filter((l) => !l.trim().startsWith('//')).map((l) => hexFloat(l.trim().replace(/,$/, '')));
const words = branch(expSrc, '.tab = {', 'N == 128').join(' ').match(/0x[0-9a-f]+/gi).map((w) => BigInt(w));
if (expPoly.length !== 4 || words.length !== 256) throw new Error('exp table: unexpected size');
const bits = new BigUint64Array(1), dbl = new Float64Array(bits.buffer);
const expTail = [], expHi = [], expLo = [];
for (let i = 0; i < 128; i++) {
  bits[0] = words[2 * i]; expTail.push(dbl[0]);
  expHi.push(Number(words[2 * i + 1] >> 32n) | 0); expLo.push(Number(words[2 * i + 1] & 0xffffffffn));
}
const invln2N = hexFloat(/\.invln2N = ([^ ]+) \* N/.exec(expSrc)[1]) * 128;
const neg = branch(expSrc, '// -ln2/N', 'N == 128').join(' ').match(num).map(hexFloat);

const list = (a) => a.map((v) => (Object.is(v, -0) ? '-0' : String(v))).join(', ');
const js = `// Made by tools/mars/mathtables.mjs from Arm's optimized routines (math/pow_log_data.c,
// math/exp_data.c; Copyright (c) 2018-2023 Arm Limited; MIT). Do not edit: every digit
// is part of the height model, and a change here changes the terrain version.
export const LN2_HI = ${hf(logSrc, 'ln2hi')}, LN2_LO = ${hf(logSrc, 'ln2lo')};
export const LOG_POLY = [${list(logPoly)}];
// 128 rows: 1/c, log(c) to 2^-43, the rest of log(c).
export const LOG_TAB = new Float64Array([${list(logTab)}]);
export const INV_LN2_N = ${invln2N}, NEG_LN2_HI_N = ${neg[0]}, NEG_LN2_LO_N = ${neg[1]};
export const EXP_POLY = [${list(expPoly)}];
// 128 rows: the tail of 2^(k/128), and the two words of its bits with k/128 taken off the exponent.
export const EXP_TAIL = new Float64Array([${list(expTail)}]);
export const EXP_HI = new Int32Array([${list(expHi)}]);
export const EXP_LO = new Uint32Array([${list(expLo)}]);
`;
await writeFile(out, js);
console.log(`wrote ${out}: ${js.length} bytes`);
