import assert from 'node:assert/strict';
import test from 'node:test';
import { Land, parcelView } from '../world-land.js';
import { harness } from './world-fixture.js';

test('D6: each land_get parcel row carries its site (both land.mine and land.near)', async (t) => {
  const h = await harness(t);
  const alice = h.player('Alice');
  const jezeroPlot = h.plot(alice, [0, 300]);
  const korolevPlot = h.world.land.grant(alice, 'korolev', { pos: [0, 0], side_m: 120 }).parcel;

  assert.equal(jezeroPlot.site, 'jezero');
  assert.equal(korolevPlot.site, 'korolev');

  const mine = h.world.land.mine(alice).parcels;
  assert.equal(mine.length, 2);
  const byId = new Map(mine.map((p) => [p.id, p]));
  assert.equal(byId.get(jezeroPlot.id).site, 'jezero');
  assert.equal(byId.get(korolevPlot.id).site, 'korolev');

  const nearJezero = h.world.land.near('jezero', [0, 300], 500).parcels;
  assert.ok(nearJezero.length >= 1);
  assert.ok(nearJezero.every((p) => p.site === 'jezero'));

  const nearKorolev = h.world.land.near('korolev', [0, 0], 500).parcels;
  assert.ok(nearKorolev.length >= 1);
  assert.ok(nearKorolev.every((p) => p.site === 'korolev'));

  // Even a parcel added directly to Land without an explicit site inherits Land's site.
  const land = new Land('korolev', 'founder-id');
  land.add({ id: 'plot-direct', kind: 'plot', owner: alice, rect: [-60, -60, 60, 60], open: false });
  assert.equal(parcelView(land.parcels.get('plot-direct')).site, 'korolev');
});
