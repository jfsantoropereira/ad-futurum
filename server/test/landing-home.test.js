// A first player's hold (a bank, four Fold arrays, a Pup) landed on Jezero's own ground
// on spots of every facing, iohollow's among them (spot 2, where the Pup once could
// not reach its own bank): from where it landed, the Pup charges at its own bank and
// then discharges into it, through the engine's own approach. tools/landing/home-charge.mjs
// runs the same on every spot of both sites.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTerrainModel } from '../../shared/terrain/node.js';
import { describeDesign, loadSpots, loadTowards, planLanding } from '../landing.js';
import { harness } from './world-fixture.js';

// Jezero spots whose plots face east (2, iohollow's), south (1), north (27) and west (16).
const SPOTS = [2, 1, 27, 16];

test('a landed Pup charges at and discharges into its own bank from where it landed, on every facing', { timeout: 900000 }, async (t) => {
  const ground = (await loadTerrainModel('jezero')).provider();
  const h = await harness(t, { provider: ground });
  const files = ['starship', 'battery-bank', 'fold-array', 'starter-buggy'];
  const d = Object.fromEntries(files.map((file) => [file, h.shipped(file + '.json')]));
  const designs = new Map(Object.values(d).map((x) => [x.id, describeDesign(JSON.parse(x.json), x.stats)]));
  const owners = SPOTS.map((i) => h.player('Home ' + i));
  const spots = loadSpots().jezero;
  const plan = planLanding({
    time: h.time, designs, terrain: { jezero: ground }, towards: loadTowards(),
    ships: owners.map((owner, i) => ({ id: 'ship' + i, site: 'jezero', number: 1, signup: i + 1, owner })),
    cargo: owners.flatMap((_, i) => [['battery-bank', 1], ['fold-array', 4], ['starter-buggy', 1]]
      .map(([file, qty], slot) => ({ ship_id: 'ship' + i, design_id: d[file].id, slot, qty }))),
    spots: { jezero: SPOTS.map((i) => spots[i]) }, starship: { design_id: d.starship.id, ...designs.get(d.starship.id) },
  });
  assert.deepEqual(plan.kept, []);
  assert.deepEqual(plan.unreached, []);
  const edge = ({ rect, things }) => {
    const [x, z] = things[0].pos, dx = x - (rect[0] + rect[2]) / 2, dz = z - (rect[1] + rect[3]) / 2;
    return Math.abs(dx) > Math.abs(dz) ? (dx > 0 ? 'east' : 'west') : (dz > 0 ? 'south' : 'north');
  };
  assert.deepEqual(plan.landings.map(edge).toSorted(), ['east', 'north', 'south', 'west']);
  assert.deepEqual(h.world.landShips(plan).landed, owners.map((_, i) => 'ship' + i));
  // The planning throttle can refuse an order for a moment: the world runs on and it is given again.
  const retry = async (order) => {
    for (let tries = 0; ; tries++) {
      try { return order(); } catch (error) {
        if (error.status !== 429 || tries > 20) throw error;
        await h.at(h.time + 15000);
      }
    }
  };
  for (const [i, landing] of plan.landings.entries()) {
    const pup = landing.things.find(({ design_id }) => design_id === d['starter-buggy'].id);
    const bank = landing.things.find(({ design_id }) => design_id === d['battery-bank'].id);
    for (const step of [{ kind: 'charge', source: bank.id, to_fraction: 0.9 }, { kind: 'discharge', to: bank.id, to_fraction: 0.1 }]) {
      const before = h.world.get(pup.id).thing.state.battery_Wh;
      await retry(() => h.world.command(owners[i], pup.id, step));
      const doing = (thing) => (thing.current?.kind ?? thing.plan?.[0]?.kind) === step.kind;
      const moved = () => {
        const { thing } = h.world.get(pup.id);
        return thing.status === 'stopped' || Math.abs(thing.state.battery_Wh - before) > 5 && doing(thing);
      };
      await h.until(moved, 1800000, 10000);
      const { thing } = h.world.get(pup.id);
      // Charging or discharging there, or done with it (a discharge to 10% can finish within a step).
      const working = doing(thing) || thing.status === 'stopped' && thing.reason === 'done';
      assert.ok(working && (step.kind === 'charge' ? thing.state.battery_Wh > before + 5 : thing.state.battery_Wh < before - 5),
        `${edge(landing)} plot, spot ${SPOTS[i]}: ${step.kind} from where the Pup landed at ${pup.pos}: ${thing.status}/${thing.reason} at ${thing.state.pos}`);
      await retry(() => h.world.stop(owners[i], pup.id));
      await h.at(h.time + 60000);
    }
  }
});
