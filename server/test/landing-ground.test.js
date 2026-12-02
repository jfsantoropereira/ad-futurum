// Landed holds on Jezero's own ground: every machine the layout lands can drive off
// its plot and back, in the real world with the engine's own route search.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTerrainModel } from '../../shared/terrain/node.js';
import { describeDesign, planLanding } from '../landing.js';
import { harness } from './world-fixture.js';

test('every landed machine drives off its plot and back on real ground', { timeout: 600000 }, async (t) => {
  const ground = (await loadTerrainModel('jezero')).provider();
  const h = await harness(t, { provider: ground });
  const files = ['starship', 'excavator', 'hauler', 'fabricator', 'battery-bank', 'fold-array', 'starter-buggy', 'starter-truck'];
  const d = Object.fromEntries(files.map((file) => [file, h.design(file + '.json')]));
  const designs = new Map(Object.values(d).map((x) => [x.id, describeDesign(JSON.parse(x.json), x.stats)]));
  // The hold that once wedged an excavator, and a producer's, on two fleet-field spots.
  const holds = [[['excavator', 1], ['hauler', 1], ['fabricator', 1]],
    [['excavator', 1], ['hauler', 1], ['battery-bank', 2], ['fold-array', 120], ['starter-buggy', 3], ['starter-truck', 1]]];
  const owners = holds.map((_, i) => h.player('Lander ' + i));
  const plan = planLanding({
    time: h.time, designs, terrain: { jezero: ground }, towards: { jezero: [2400, -4300] },
    ships: holds.map((_, i) => ({ id: 'ship' + i, site: 'jezero', number: 1, signup: i + 1, owner: owners[i] })),
    cargo: holds.flatMap((rows, i) => rows.map(([file, qty]) => ({ ship_id: 'ship' + i, design_id: d[file].id, slot: -1, qty }))),
    spots: { jezero: [[2100, -3000], [1800, -3450]] }, starship: { design_id: d.starship.id, ...designs.get(d.starship.id) },
  });
  assert.deepEqual(plan.kept.map(({ design_id, reason }) => `${design_id === d['fold-array'].id ? 'fold' : design_id} ${reason}`),
    Array(40).fill('fold no_room'));
  assert.deepEqual(plan.unreached, []);
  assert.deepEqual(h.world.landShips(plan), { landed: ['ship0', 'ship1'], skipped: [] });
  for (const [i, landing] of plan.landings.entries()) {
    for (const thing of landing.things.filter(({ design_id }) => designs.get(design_id).role === 'drive')) {
      const start = thing.pos, [x0, z0, x1, z1] = landing.rect;
      // Out past the nearest edge, then back to where it landed.
      const gaps = [start[0] - x0, x1 - start[0], start[1] - z0, z1 - start[1]], k = gaps.indexOf(Math.min(...gaps));
      const out = [k === 0 ? x0 - 6 : k === 1 ? x1 + 6 : start[0], k === 2 ? z0 - 6 : k === 3 ? z1 + 6 : start[1]];
      for (const pos of [out, start]) {
        h.world.program(owners[i], thing.id, [{ kind: 'go_to', pos }]);
        await h.until(() => !['running', 'waiting'].includes(h.world.get(thing.id).thing.status), 1800000, 5000);
        const { status, reason, state } = h.world.get(thing.id).thing;
        assert.equal(`${status}/${reason}`, 'stopped/done', `${thing.id} to ${pos}: ${status}/${reason} at ${state.pos}`);
        assert.ok(Math.hypot(state.pos[0] - pos[0], state.pos[1] - pos[1]) < 0.01);
      }
    }
  }
});
