// What the guide tells of a machine built on Mars (docs/WORLD.md, Building with a fabricator):
// it starts empty, cannot drive to a charger, and charges where it stands from a bank in reach.
import assert from 'node:assert/strict';
import test from 'node:test';
import { harness, make } from './world-fixture.js';

async function stranded(t, gap_m) {
  const h = await harness(t);
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  const bank = h.design('battery-bank.json'), rover = h.design('pathfinder-rover.json');
  h.add(make('bank', owner, bank, { kind: 'placement', pos: [0, 0], time: h.time, battery_Wh: bank.stats.perf.battery_Wh * 0.3 }));
  const keepOut = h.world.get('bank').thing.keep_out_m;
  h.add(make('rover', owner, rover, { pos: [keepOut + 3 + gap_m, 0], time: h.time, battery_Wh: 0 }));
  h.world.command(owner, 'rover', { kind: 'charge', source: 'bank', to_fraction: 0.5 });
  await h.until(() => h.status('rover').startsWith('stopped'), 3600000, 10000);
  return { h };
}

test('an empty machine whose edge is within 5 m of its bank\'s keep-out charges where it stands', async (t) => {
  const { h } = await stranded(t, 0);
  assert.equal(h.status('rover'), 'stopped/done');
  assert.ok(h.world.get('rover').state.battery_Wh > 0);
});

test('an empty machine further away cannot drive to the bank', async (t) => {
  const { h } = await stranded(t, 20);
  assert.equal(h.status('rover'), 'stopped/no_charge');
  assert.equal(h.world.get('rover').state.battery_Wh, 0);
});

// docs/WORLD.md, Charging: a generator's output goes to its owner's banks first.
async function atReactor(t, withBank) {
  const h = await harness(t);
  const owner = h.player('Ann');
  h.plot(owner, [0, 0], 400);
  const reactor = h.design('reactor-unit.json'), rover = h.design('pathfinder-rover.json'), bank = h.design('battery-bank.json');
  h.add(make('reactor', owner, reactor, { kind: 'placement', pos: [0, 0], time: h.time }));
  if (withBank) h.add(make('bank', owner, bank, { kind: 'placement', pos: [0, 150], time: h.time, battery_Wh: 0 }));
  const keepOut = h.world.get('reactor').thing.keep_out_m;
  h.add(make('rover', owner, rover, { pos: [keepOut + 3, 0], time: h.time, battery_Wh: rover.stats.perf.battery_Wh * 0.2 }));
  h.world.command(owner, 'rover', { kind: 'charge', source: 'reactor', to_fraction: 0.6 });
  await h.at(h.time + 120000);
  return h;
}

test('a machine charges at its owner\'s generator when the owner has no bank there', async (t) => {
  const h = await atReactor(t, false);
  const rover = h.design('pathfinder-rover.json');
  assert.ok(h.world.get('rover').state.battery_Wh > rover.stats.perf.battery_Wh * 0.2, h.status('rover'));
});

test('with a bank that takes the output, the machine at the generator gets nothing: charger_empty', async (t) => {
  const h = await atReactor(t, true);
  assert.equal(h.status('rover'), 'waiting/charger_empty');
});

test('a fabricator design with a battery is a bank: a machine beside it charges from it', async (t) => {
  const h = await harness(t);
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  const fabricator = h.design('fabricator.json', (raw) => {
    raw.name = 'Fabricator with a battery';
    raw.parts.push({ type: 'battery', size: [1, 0.5, 1], pos: [-1.3, 0.25, 2.2], chem: 'lfp' });
  });
  assert.ok(fabricator.stats.ok, JSON.stringify(fabricator.stats.errors));
  const rover = h.design('pathfinder-rover.json');
  h.add(make('fab', owner, fabricator, { kind: 'placement', pos: [0, 0], time: h.time, battery_Wh: fabricator.stats.perf.battery_Wh }));
  const keepOut = h.world.get('fab').thing.keep_out_m;
  h.add(make('rover', owner, rover, { pos: [keepOut + 2, 0], time: h.time, battery_Wh: 0 }));
  h.world.command(owner, 'rover', { kind: 'charge', source: 'fab', to_fraction: 0.1 });
  await h.until(() => h.status('rover').startsWith('stopped'), 3600000, 10000);
  assert.equal(h.status('rover'), 'stopped/done');
});
