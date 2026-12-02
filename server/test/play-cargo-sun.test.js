// world_status's next sunrise and sunset, at fixed instants (review of A4/A5):
// just after a crossing the next one is about a sol away and must still be found.
import assert from 'node:assert/strict';
import test from 'node:test';
import { nextSunCrossing } from '../game.js';
import { SITES } from '../../shared/constants.js';
import { SOL_MS, sunAtSite } from '../../shared/marstime.js';

const up = (site, t) => sunAtSite(SITES[site].lat, SITES[site].lon, t).elevation > 0;

test('just after a sunrise or sunset the next one is found, about a sol later (Jezero and Korolev)', () => {
  const cases = [['jezero', true, '2026-12-02'], ['jezero', false, '2026-12-10'], ['korolev', false, '2026-12-02'],
    ['korolev', false, '2026-12-10'], ['korolev', true, '2027-09-01'], ['korolev', true, '2026-12-10']];
  for (const [site, rising, day] of cases) {
    const at = nextSunCrossing(site, Date.parse(day + 'T00:00:00Z'), rising);
    assert.ok(at, `${site} ${day}`);
    assert.equal(up(site, at), rising);
    assert.equal(up(site, at - 2000), !rising);
    // One second after it: the next is a sol on, give or take the season's minutes.
    const next = nextSunCrossing(site, at + 1000, rising);
    assert.ok(next, `${site} ${rising ? 'sunrise' : 'sunset'} after ${new Date(at).toISOString()}`);
    assert.ok(Math.abs(next - at - SOL_MS) < 30 * 60000, `${site} ${(next - at - SOL_MS) / 1000} s`);
    assert.equal(up(site, next), rising);
  }
});

test('the end of a polar day more than a sol away is found; null only when the sun stays up or down for two sols (Korolev)', () => {
  // Korolev's sun stays up until about 1.7 sols after this instant, then sets and rises again.
  const before = Date.parse('2027-07-25T00:00:00Z');
  for (const rising of [true, false]) {
    const at = nextSunCrossing('korolev', before, rising);
    assert.ok(at, rising ? 'sunrise' : 'sunset');
    assert.ok(at - before > 1.5 * SOL_MS && at - before < 2 * SOL_MS, String((at - before) / SOL_MS));
    assert.equal(up('korolev', at), rising);
    assert.equal(up('korolev', at - 2000), !rising);
  }

  const from = Date.parse('2027-06-01T00:00:00Z');
  assert.equal(nextSunCrossing('korolev', from, true), null);
  assert.equal(nextSunCrossing('korolev', from, false), null);
  const state = up('korolev', from);
  for (let t = from; t <= from + 2 * SOL_MS; t += 5 * 60000) assert.equal(up('korolev', t), state);
});
