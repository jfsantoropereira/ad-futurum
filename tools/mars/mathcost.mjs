#!/usr/bin/env node
// What the height model's own sin, cos, atan2, hypot and pow cost beside the
// engine's, a call. They are slower to call than the engine's built-ins (a
// built-in is compiled into its caller) except hypot, which is the one the
// height field calls most: 8 to 21 times a sample, against about one sin and a
// third of a pow. Least CPU time of several rounds, so a busy machine does not
// spoil it.
//   node tools/mars/mathcost.mjs
import * as M from '../../shared/terrain/math.js';

const N = 4e6, xs = new Float64Array(4096), ys = new Float64Array(4096), us = new Float64Array(4096);
let s = 1;
const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
for (let i = 0; i < 4096; i++) { xs[i] = (rnd() - 0.5) * 6000; ys[i] = (rnd() - 0.5) * 6000; us[i] = rnd(); }
const cpu = () => process.cpuUsage().user / 1000;
// Each loop is written out: a function handed in would be called through a pointer and measure that instead.
const LOOPS = {
  'Math.sin': () => { let a = 0; for (let i = 0; i < N; i++) a += Math.sin(xs[i & 4095]); return a; },
  'sin': () => { let a = 0; for (let i = 0; i < N; i++) a += M.sin(xs[i & 4095]); return a; },
  'Math.cos': () => { let a = 0; for (let i = 0; i < N; i++) a += Math.cos(xs[i & 4095]); return a; },
  'cos': () => { let a = 0; for (let i = 0; i < N; i++) a += M.cos(xs[i & 4095]); return a; },
  'Math.atan2': () => { let a = 0; for (let i = 0; i < N; i++) a += Math.atan2(xs[i & 4095], ys[i & 4095]); return a; },
  'atan2': () => { let a = 0; for (let i = 0; i < N; i++) a += M.atan2(xs[i & 4095], ys[i & 4095]); return a; },
  'Math.hypot': () => { let a = 0; for (let i = 0; i < N; i++) a += Math.hypot(xs[i & 4095], ys[i & 4095]); return a; },
  'hypot': () => { let a = 0; for (let i = 0; i < N; i++) a += M.hypot(xs[i & 4095], ys[i & 4095]); return a; },
  'Math.pow': () => { let a = 0; for (let i = 0; i < N; i++) a += us[i & 4095] ** 1.7; return a; },
  'pow': () => { let a = 0; for (let i = 0; i < N; i++) a += M.pow(us[i & 4095], 1.7); return a; },
};
const best = {};
for (let round = 0; round < 6; round++) for (const [name, loop] of Object.entries(LOOPS)) {
  const t = cpu(); loop();
  best[name] = Math.min(best[name] ?? Infinity, (cpu() - t) * 1e6 / N);
}
for (const name of ['sin', 'cos', 'atan2', 'hypot', 'pow']) console.log(`${name.padEnd(6)} engine ${best['Math.' + name].toFixed(1).padStart(5)} ns   shared/terrain/math.js ${best[name].toFixed(1).padStart(5)} ns`);
