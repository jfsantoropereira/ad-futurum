import assert from 'node:assert/strict';
import test from 'node:test';
import * as worldLand from '../world-land.js';

const { Land, LAND } = worldLand;

test('D8: landLimits explains claims_per_ship: 0 in plain words and omits the note when claims are enabled', () => {
  assert.equal(typeof worldLand.landLimits, 'function', 'landLimits should be exported');

  const off = worldLand.landLimits(LAND);
  assert.equal(off.claims_per_ship, 0);
  assert.equal(off.plot_side_m, LAND.plot_side_m);
  assert.equal(off.claim_area_m2, LAND.claim_area_m2);
  assert.equal(off.claim_lapse_ms, LAND.claim_lapse_ms);
  assert.equal(off.gap_m, LAND.gap_m);
  assert.equal(typeof off.claims_note, 'string');
  assert.match(off.claims_note, /claims.*off/i);
  assert.match(off.claims_note, /plots.*landed ships/i);

  const land = new Land('jezero', 'founder-id');
  assert.deepEqual(land.limits(), off);

  const enabled = worldLand.landLimits({ ...LAND, claims_per_ship: 2 });
  assert.equal(enabled.claims_per_ship, 2);
  assert.equal(Object.hasOwn(enabled, 'claims_note'), false);
});
