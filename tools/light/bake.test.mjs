// node --test tools/light/bake.test.mjs
// The hill shadow bake (client/src/gfx/heightShadow.js): it follows the sun, a
// local change gives the same result as baking everything again, and the
// ground height is there at night.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createHeightShadow } from '../../client/src/gfx/heightShadow.js';

const hill = (x, z) => 30 * Math.exp(-((x - 40) ** 2 + (z + 20) ** 2) / 900) + 2 * Math.sin(x * 0.05) * Math.cos(z * 0.07);
const sunAt = (az, el) => new THREE.Vector3(Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az));
const deg = Math.PI / 180;
const origin = new THREE.Vector3();
const shadowAt = (hf, x, z) => {
  const lv = hf.levels[0], n = 512, m = (n - 1) / 2;
  const i = Math.round((x - lv.cx) / lv.cell + m), j = Math.round((z - lv.cz) / lv.cell + m);
  return THREE.DataUtils.fromHalfFloat(lv.data[(j * n + i) * 2]);
};

test('the bake follows the sun', () => {
  const hf = createHeightShadow();
  hf.coarseFirst = false;                     // every level read in full at once: one sweep each
  hf.setHeight(hill);
  hf.setSun(sunAt(0, 15 * deg), 15);          // sun in the east (+x), low
  hf.flush(origin);
  assert.equal(hf.stats.sweeps, 4);
  assert.ok(shadowAt(hf, -20, -20) > 0, 'west of the hill is in its shadow');
  assert.ok(shadowAt(hf, 100, -20) < 0, 'east of the hill is lit');
  hf.setSun(sunAt(0.1 * deg, 15 * deg), 15);  // less than a quarter degree: nothing to do
  hf.flush(origin);
  assert.equal(hf.stats.sweeps, 4);
  hf.setSun(sunAt(180 * deg, 15 * deg), 15);  // sun in the west
  assert.ok(hf.busy);
  const t0 = performance.now();
  hf.flush(origin);
  const ms = performance.now() - t0;
  assert.equal(hf.stats.sweeps, 8);
  assert.ok(shadowAt(hf, 100, -20) > 0, 'east of the hill is in its shadow now');
  assert.ok(shadowAt(hf, -20, -20) < 0, 'west of the hill is lit now');
  console.log(`re-bake of four levels: ${ms.toFixed(0)} ms`);
});

test('a re-bake is cut into slices', () => {
  const hf = createHeightShadow();
  hf.setHeight(hill);
  hf.setSun(sunAt(0, 15 * deg), 15);
  hf.flush(origin);
  hf.setSun(sunAt(40 * deg, 15 * deg), 15);
  const slices = [];
  // CPU time: the bake looks at the clock between steps, so another program can only make a slice shorter.
  while (hf.busy) {
    const start = process.threadCpuUsage();
    hf.update(origin, 4);
    const { user, system } = process.threadCpuUsage(start);
    slices.push((user + system) / 1000);
    assert.ok(slices.length < 4000);
  }
  slices.sort((x, y) => x - y);
  const typical = slices[Math.floor(slices.length * 0.8)], worst = slices[slices.length - 1];
  console.log(`re-bake at 4 ms a frame: ${slices.length} frames, typical slice ${typical.toFixed(1)} ms, worst ${worst.toFixed(1)} ms`);
  assert.ok(slices.length > 1, 'the re-bake is spread over frames');
  assert.ok(typical < 8, `slices take ${typical} ms of CPU`);
});

for (const [name, az] of [['east', 0], ['south-west', 140 * deg], ['north', -90 * deg]]) {
  for (const big of [false, true]) {
    test(`a ${big ? 'large' : 'small'} local change equals a full bake (sun ${name})`, () => {
      let pile = false;
      const r = big ? 9 : 1.6;
      const ground = (x, z) => hill(x, z) + (pile ? 1.5 * r * Math.max(0, 1 - Math.hypot(x + 60, z - 30) / r) - 0.4 * r * Math.max(0, 1 - Math.hypot(x - 10, z - 80) / r) : 0);
      const sun = sunAt(az, 12 * deg);
      const a = createHeightShadow();
      a.coarseFirst = false;
      a.setHeight(ground); a.setSun(sun, 12); a.flush(origin);
      pile = true;
      a.touch(-60 - r, 30 - r, -60 + r, 30 + r); a.touch(10 - r, 80 - r, 10 + r, 80 + r);
      assert.ok(a.busy);
      a.flush(origin);
      // A change smaller than the next level's cells is a patch of the finest level alone.
      if (!big) { assert.equal(a.stats.sweeps, 4, 'no full sweep'); assert.ok(a.stats.patches >= 1); }
      const b = createHeightShadow();
      b.setHeight(ground); b.setSun(sun, 12); b.flush(origin);
      let worst = 0;
      const da = a.levels[0].data, db = b.levels[0].data;
      for (let i = 0; i < da.length; i++) worst = Math.max(worst, Math.abs(THREE.DataUtils.fromHalfFloat(da[i]) - THREE.DataUtils.fromHalfFloat(db[i])));
      assert.ok(worst < 0.02, `patched bake differs from a full one by ${worst}`);
      assert.ok(a.groundVersion >= 2, 'the contact map is told the ground changed');
    });
  }
}

test('a first pass at a fraction of the work, and the same bake in the end', () => {
  const sun = sunAt(30 * deg, 14 * deg);
  let calls = 0;
  const counted = (x, z) => { calls++; return hill(x, z); };
  const whole = createHeightShadow();
  whole.coarseFirst = false;
  whole.setHeight(counted); whole.setSun(sun, 14); whole.flush(origin);
  const all = calls;
  calls = 0;
  const hf = createHeightShadow();
  hf.setHeight(counted); hf.setSun(sun, 14);
  hf.settle(origin);
  const first = calls;
  // Every level is there and swept after the first pass: a hill already throws its shadow.
  assert.deepEqual(hf.on.toArray(), [1, 1, 1, 1]);
  assert.ok(first < all / 8, `first pass took ${first} of ${all} height samples`);
  assert.ok(hf.refining && hf.busy, 'the sharpening is still to come');
  let frames = 0;
  while (hf.busy) { hf.update(origin, 4); assert.ok(++frames < 5000); }
  assert.equal(calls, all, 'no sample is taken twice');
  for (let L = 0; L < 4; L++) {
    const a = whole.levels[L].data, b = hf.levels[L].data;
    let differ = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) differ++;
    assert.equal(differ, 0, `level ${L} differs from a bake done in one go`);
  }
  console.log(`first pass ${first} of ${all} height samples; the rest in ${frames} slices of 4 ms`);
});

test('ground that changes while a bake is still coarse ends up the same', () => {
  let pile = false;
  const ground = (x, z) => hill(x, z) + (pile ? 6 * Math.max(0, 1 - Math.hypot(x + 60, z - 30) / 9) : 0);
  const sun = sunAt(140 * deg, 12 * deg);
  const a = createHeightShadow();
  a.setHeight(ground); a.setSun(sun, 12); a.settle(origin);
  pile = true;
  a.touch(-69, 21, -51, 39);
  a.flush(origin);
  const b = createHeightShadow();
  b.coarseFirst = false;
  b.setHeight(ground); b.setSun(sun, 12); b.flush(origin);
  let worst = 0;
  const da = a.levels[0].data, db = b.levels[0].data;
  for (let i = 0; i < da.length; i++) worst = Math.max(worst, Math.abs(THREE.DataUtils.fromHalfFloat(da[i]) - THREE.DataUtils.fromHalfFloat(db[i])));
  assert.ok(worst < 0.02, `differs by ${worst}`);
});

test('the ground height is there at night, with no shadow', () => {
  const hf = createHeightShadow();
  hf.setHeight(hill);
  hf.setSun(sunAt(0, -5 * deg), -5);
  hf.flush(origin);
  assert.equal(hf.on.x, 1);
  const lv = hf.levels[0], n = 512, o = (100 * n + 300);
  assert.ok(THREE.DataUtils.fromHalfFloat(lv.data[o * 2]) < 0, 'lit');
  const m = (n - 1) / 2, x = lv.cx + (300 - m) * lv.cell, z = lv.cz + (100 - m) * lv.cell;
  assert.ok(Math.abs(THREE.DataUtils.fromHalfFloat(lv.data[o * 2 + 1]) + hf.rects[0].w - hill(x, z)) < 0.05, 'height');
});
