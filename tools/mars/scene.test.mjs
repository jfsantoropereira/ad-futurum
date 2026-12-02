// Small rules of the Mars scene that can be checked without a browser.
//   node --test tools/mars/scene.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { palletRun } from '../../client/src/scenes/mars/carrierRun.js';
import { lampLight, LAMP_REACH } from '../../client/src/scenes/mars/worked.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('a lamp lights the ground softly: brightest under it, falling all the way, nothing past its reach', () => {
  const range = 9.3;
  let last = lampLight(0, range);
  assert.ok(last > 0.8 && last <= 1);
  for (let r = 0.5; r <= LAMP_REACH * range + 1; r += 0.5) {
    const l = lampLight(r, range);
    assert.ok(l <= last + 1e-12, `brighter at ${r} m than nearer`);
    // (no hard disc: no step of more than a twelfth of full light in half a metre)
    assert.ok(last - l < 1 / 12, `a step at ${r} m`);
    last = l;
  }
  assert.equal(lampLight(LAMP_REACH * range, range), 0);
  assert.equal(lampLight(3, 0), 0);
  // Where the old pool had its hard edge there is still light, and it is a small share of the light under the bulb.
  const edge = lampLight(range, range);
  assert.ok(edge > 0.05 && edge < 0.2, `at its old radius ${edge}`);
  // Lamps down both sides of a street leave no dark gap: ten metres from the nearest there is light from it alone.
  assert.ok(lampLight(10, range) > 0.05);
});

test('a carrier is loaded from its stand at the ship to its stand in the yard, and not on the way back or to the banks', () => {
  const cargo = { from: [100, 0], to: [-100, 0] };
  const program = [{ kind: 'repeat', steps: [
    { kind: 'if', condition: { kind: 'battery_below', fraction: 0.3 }, then: [{ kind: 'go_to', pos: [50, 2] }, { kind: 'go_to', pos: [0, 40] }, { kind: 'charge' }, { kind: 'go_to', pos: [50, -2] }, { kind: 'go_to', pos: [100, 0] }] },
    { kind: 'wait', seconds: 300 },
    { kind: 'go_to', pos: [50, 2] }, { kind: 'go_to', pos: [-60, 2] }, { kind: 'go_to', pos: [-100, 0] },
    { kind: 'wait', seconds: 240 },
    { kind: 'go_to', pos: [-60, -2] }, { kind: 'go_to', pos: [50, -2] }, { kind: 'go_to', pos: [100, 0] },
  ] }];
  const run = palletRun(program, cargo);
  assert.equal(run.reserve, 0.3);
  assert.equal(run.leg([-60, 2], false), 1, 'on the way out, past where the way to the banks turns off');
  assert.equal(run.leg([-100, 0], false), 1, 'arriving in the yard');
  assert.equal(run.leg([-60, -2], false), -1, 'on the way back');
  assert.equal(run.leg([0, 40], false), -1, 'at the banks');
  assert.equal(run.leg([50, 2], false), 1, 'where both ways pass, with charge in hand: the pallet run');
  assert.equal(run.leg([50, 2], true), -1, 'where both ways pass, under the reserve: going to charge');
  assert.equal(run.leg([7, 7], false), 0, 'a place of neither way');
  assert.equal(palletRun(null, cargo), null);
});

test('the carriers of both sites have runs their programs tell apart (when the layout gives them programs)', (t) => {
  let seen = 0;
  for (const site of ['jezero', 'korolev']) {
    const layout = JSON.parse(fs.readFileSync(path.join(root, `content/season0/site-${site}.json`), 'utf8'));
    for (const m of layout.machines || []) {
      if (!m.cargo || !m.program) continue;
      seen++;
      const run = palletRun(m.program, m.cargo);
      assert.equal(run.leg(m.cargo.to, false), 1, `${site} ${m.key}: arriving in the yard it is loaded`);
      assert.equal(run.leg(m.cargo.from, false), -1, `${site} ${m.key}: arriving at the ship it is not`);
    }
  }
  if (!seen) t.skip('no carrier has a program in the site files as they are now');
});
