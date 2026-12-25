// The manifest's plot check (plotFit) and the landing's layout (planLanding) must leave the same pieces aboard.
// Hold 14 alone takes most of the time, so it has a test file of its own that runs beside the rest.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { testTerrain } from '../../shared/sim/terrain.js';
import { describeDesign, planLanding, plotFit } from '../landing.js';
import { root } from './fixture.js';

const files = ['starship', 'fold-array', 'battery-bank', 'solar-array', 'tank-oxygen', 'fabricator', 'excavator', 'hauler',
  'starter-buggy', 'starter-truck', 'lamp-post', 'beacon', 'power-hub', 'habitat', 'greenhouse'];
export const designs = new Map(files.map((file) => [file, describeDesign(JSON.parse(readFileSync(path.join(root, 'content/season0', file + '.json'), 'utf8')))]));
export const describe = (id) => designs.get(id) ?? { ok: false };
export const starship = { design_id: 'starship', ...designs.get('starship') };

/** The sixty holds whose number `wanted` accepts. */
export function agree(wanted) {
  let seed = 7;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pool = files.slice(1), ground = testTerrain();   // one ground, so its worked-out ways out are kept
  for (let round = 0; round < 60; round++) {
    const rows = [], kinds = 1 + Math.floor(random() * 6);
    for (let k = 0; k < kinds; k++) {
      const design_id = pool[Math.floor(random() * pool.length)];
      rows.push({ ship_id: 's', design_id, slot: random() < 0.3 ? Math.floor(random() * 6) : -1, qty: 1 + Math.floor(random() * (random() < 0.3 ? 120 : 12)) });
    }
    if (!wanted(round)) continue;   // (after the hold is drawn: each keeps its number)
    const fit = plotFit(rows, describe, starship);
    for (const terrain of [{}, { jezero: ground }]) {
      const plan = planLanding({ time: 0, ships: [{ id: 's', site: 'jezero', number: 1, signup: 1, owner: { id: 'p', name: 'P' } }],
        cargo: rows, designs, spots: { jezero: [[0, 0]] }, starship, terrain });
      assert.deepEqual(plan.kept.map(({ design_id, slot, n, reason }) => ({ design_id, slot, n, reason })),
        fit.unplaced.map((piece) => ({ ...piece, reason: 'no_room' })), `hold ${round}: ${JSON.stringify(rows)}`);
      assert.equal(plan.landings[0].things.length - 1, fit.placed);
    }
  }
}
