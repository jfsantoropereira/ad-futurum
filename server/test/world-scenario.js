// A busy quarter hour of two players' machines, for the tests that compare one run of it with another.
import { EPOCH, forever, harness, make } from './world-fixture.js';

/** Two owners and FOUNDER: diggers sharing a quarry and a pile, charging from their owner's bank, a digger loading a hauler, a shuttle, and idle machines. */
export function scenario(h, { reverse = false } = {}) {
  const names = ['ann', 'bob'];
  if (reverse) names.reverse();
  const players = Object.fromEntries(names.map((name) => [name, h.player(name)]));
  const { ann, bob } = players;
  const sprout = h.design('starter-digger.json'), mule = h.design('hauler.json'), bank = h.design('battery-bank.json');
  const cap = sprout.stats.perf.battery_Wh;
  for (const [owner, pos] of reverse ? [[bob, [400, 0]], [ann, [0, 0]]] : [[ann, [0, 0]], [bob, [400, 0]]]) h.plot(owner, pos);
  const quarry = (source, pile) => forever([
    { kind: 'if', condition: { kind: 'battery_below', fraction: 0.35 }, then: [{ kind: 'charge', source, to_fraction: 0.6 }] },
    { kind: 'dig', from: [2, -4], to: [10, 4], depth_m: 0.5, on_full: 'next' }, { kind: 'dump', pos: pile, radius_m: 8 }]);
  const list = [
    make('a-bank', ann, bank, { kind: 'placement', pos: [-40, 0], battery_Wh: 40000 }),
    make('dg0', ann, sprout, { pos: [-4, -6], battery_Wh: cap * 0.36, program: quarry('a-bank', [-20, 30]) }),
    make('dg1', ann, sprout, { pos: [-4, 0], battery_Wh: cap * 0.5, program: quarry('a-bank', [-20, 30]) }),
    make('dg2', ann, sprout, { pos: [-4, 6], battery_Wh: cap * 0.37, program: quarry('a-bank', [-20, 30]) }),
    // A digger that loads a hauler, and tips for itself when the hauler is away.
    make('loader', ann, sprout, { pos: [26, -30], program: forever([
      { kind: 'dig', from: [30, -34], to: [36, -28], depth_m: 0.3, on_full: 'next' },
      { kind: 'go_to', pos: [26, -24] },
      { kind: 'transfer', to: 'hauler', seconds: 40, on: { no_receiver: [{ kind: 'dump', pos: [10, -45], radius_m: 5 }] } }]) }),
    make('hauler', ann, mule, { pos: [22, -20], program: forever([
      { kind: 'go_to', pos: [22, -22] }, { kind: 'load', seconds: 240 }, { kind: 'dump', pos: [-30, -40], radius_m: 8 }]) }),
    make('idle-a', ann, mule, { pos: [6, 0] }),
    make('b-bank', bob, bank, { kind: 'placement', pos: [360, 0], battery_Wh: 30000 }),
    make('bd0', bob, sprout, { pos: [396, -6], battery_Wh: cap * 0.36, program: forever([
      { kind: 'if', condition: { kind: 'battery_below', fraction: 0.35 }, then: [{ kind: 'charge', source: 'b-bank', to_fraction: 0.5 }] },
      { kind: 'dig', from: [402, -4], to: [408, 4], depth_m: 0.4, on_full: 'next' }, { kind: 'dump', pos: [380, 30], radius_m: 8 }]) }),
    make('mv', bob, mule, { pos: [200, -60], program: [{ kind: 'repeat', times: 40, steps: [{ kind: 'go_to', pos: [200, 60] }, { kind: 'go_to', pos: [200, -60] }] }] }),
    // A trip that has to be searched for: the straight line crosses the other owner's closed plot.
    make('around', ann, mule, { pos: [330, -100], program: [{ kind: 'repeat', times: 20, steps: [{ kind: 'go_to', pos: [470, 100] }, { kind: 'go_to', pos: [330, -100] }] }] }),
    make('f-dig', h.founder, sprout, { pos: [196, 300], program: forever([
      { kind: 'dig', from: [200, 296], to: [206, 304], depth_m: 0.3, on_full: 'next' }, { kind: 'dump', pos: [220, 320] }]) }),
  ];
  if (reverse) list.reverse();
  h.world.add(list, EPOCH);
  return { players, ids: list.map((thing) => thing.id).sort() };
}

export const END = EPOCH + 1500000;
export function random(seed) {
  return () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
}
export async function run(t, stepper, options, kinds) {
  const h = await harness(t, { withMeter: true });
  if (kinds) {
    const event = h.store.stage.event.bind(h.store.stage);
    h.store.stage.event = (site, time, view, id) => {
      for (const row of view.things) for (const s of row.plan ?? []) kinds.add(s.kind);
      return event(site, time, view, id);
    };
  }
  const made = scenario(h, options);
  await stepper(h, made);
  h.close();
  return h;
}
