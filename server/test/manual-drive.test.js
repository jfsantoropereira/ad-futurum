// A hand drive from the browser: the machine moves where it was parked, its
// battery falls by what the drive took, and the meter says so to the millijoule.
import assert from 'node:assert/strict';
import test from 'node:test';
import { marsTime, solStart } from '../../shared/marstime.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { EPOCH, flat, harness, make } from './world-fixture.js';

import { driveRates, machineModel } from '../../shared/sim/model.js';

const sol = marsTime(EPOCH).sol + 1, boundary = solStart(sol);

async function colony(t, provider = flat) {
  let h = null;
  h = await harness(t, { provider, start: boundary - 20000, meter: (rows, charges) => h.store.econ.meter(rows, charges) });
  const ada = h.player('Ada'), bo = h.player('Bo');
  h.plot(ada, [0, 0]);
  h.plot(bo, [300, 0]);
  const buggy = h.design('starter-buggy.json');
  const full = buggy.stats.perf.battery_Wh;
  const things = [
    make('ada-buggy', ada, buggy, { pos: [5, 5], battery_Wh: full * 0.8 }),
    make('ada-flat', ada, buggy, { pos: [-20, 10], battery_Wh: 0 }),
    make('bo-buggy', bo, buggy, { pos: [300, 5], battery_Wh: full }),
  ];
  h.add(things);
  const levels = (site) => new Map(site === 'jezero' ? things.map(({ id }) => [id, h.world.get(id).state.battery_Wh * 3600]) : []);
  const audit = (more) => auditEconomy({ econ: h.store.econ, world: h.world, time: h.time, levels, ...more });
  const mark = () => markEconomy({ econ: h.store.econ, world: h.world, time: h.time, levels });
  return { h, ada, bo, buggy, audit, mark };
}

const driveRows = (h, id) => [...h.store.econ.meterRows()].filter((row) => row.thing_id === id && row.kind === 'drive');

test('an owner parks a hand-driven machine: position, heading and battery move, and the books stay clean across a sol', async (t) => {
  const { h, ada, audit, mark } = await colony(t);
  await h.at(h.time + 5000);
  const start = mark();
  const before = h.world.get('ada-buggy').state.battery_Wh;
  const out = h.world.manualDrive(ada, 'ada-buggy', { pos: [25, 18], heading: 30, energy_J: 20000 });
  assert.deepEqual(out.thing.state.pos, [25, 18]);
  assert.equal(out.thing.state.heading, 30);
  const after = h.world.get('ada-buggy').state.battery_Wh;
  assert.ok(Math.abs((before - after) * 3600 - 20000) < 0.01, `battery fell by ${(before - after) * 3600} J`);
  const rows = driveRows(h, 'ada-buggy');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].mJ, 20000000);
  assert.deepEqual([...audit({ since: start })], []);

  // A second drive, then on over the sol boundary: still to the millijoule.
  await h.at(h.time + 5000);
  h.world.manualDrive(ada, 'ada-buggy', { pos: [10, 30], heading: -170, energy_J: 18000.5 });
  assert.equal(h.world.get('ada-buggy').state.heading, -170);
  await h.at(boundary + 3600000);
  const violations = audit({ since: start });
  assert.deepEqual([...violations], []);
  assert.deepEqual(violations.skipped, []);
  assert.equal(driveRows(h, 'ada-buggy').reduce((sum, { mJ }) => sum + mJ, 0), 38000500);

  // Everyone watching sees it where it was parked.
  const snapshot = JSON.parse(h.world.snapshot('jezero', false));
  const row = snapshot.things.find(({ id }) => id === 'ada-buggy');
  assert.deepEqual(row.state.pos, [10, 30]);
});

test('a drive reported as nearly free is charged at least its full driveRates floor, and never more than the battery', async (t) => {
  const { h, ada, buggy, audit, mark } = await colony(t);
  await h.at(h.time + 10000);
  const start = mark();
  const before = h.world.get('ada-buggy').state.battery_Wh * 3600;
  h.world.manualDrive(ada, 'ada-buggy', { pos: [45, 5], heading: 0, energy_J: 0.001 });
  const spent = before - h.world.get('ada-buggy').state.battery_Wh * 3600;
  const spec = machineModel(buggy.stats, buggy.design);
  const floor = driveRates(spec, 0, 'loose')(0).Wh_per_m * 3600 * 40;
  assert.ok(spent >= floor - 0.01, `spent ${spent} J, floor ${floor} J`);
  // Asking for more than it holds takes what it holds.
  await h.at(h.time + 1000);
  h.world.manualDrive(ada, 'ada-buggy', { pos: [45, 6], heading: 0, energy_J: 1e12 });
  assert.equal(h.world.get('ada-buggy').state.battery_Wh, 0);
  assert.deepEqual([...audit({ since: start })], []);
});

test('hand drives are refused for other owners, a flat battery, busy machines, bad input, teleports, ice and foreign land', async (t) => {
  const icy = { ...flat, bounds: [-500, -500, 500, 500], materialAt: (x) => (x >= -110 && x <= -100 ? 'ice' : 'loose') };
  const { h, ada, bo } = await colony(t, icy);
  await h.at(h.time + 1000);
  const fails = (fn, status, code) => assert.throws(fn, (error) => error.status === status && error.message === code, code);
  fails(() => h.world.manualDrive(bo, 'ada-buggy', { pos: [6, 6], heading: 0, energy_J: 10 }), 403, 'not_owner');
  fails(() => h.world.manualDrive(ada, 'ada-flat', { pos: [-10, 10], heading: 0, energy_J: 10 }), 409, 'no_charge');
  fails(() => h.world.manualDrive(ada, 'ada-buggy', { pos: [700, 5], heading: 0, energy_J: 10 }), 409, 'out_of_bounds');
  fails(() => h.world.manualDrive(ada, 'ada-buggy', { pos: [300, 30], heading: 0, energy_J: 10 }), 409, 'no_entry');
  // Crossing ice or jumping through foreign land is refused even when the destination is legal.
  fails(() => h.world.manualDrive(ada, 'ada-buggy', { pos: [-120, 5], heading: 0, energy_J: 1e5 }), 409, 'blocked');
  fails(() => h.world.manualDrive(ada, 'ada-buggy', { pos: [380, -35], heading: 0, energy_J: 1e6, path: [[300, -35]] }), 409, 'no_entry');
  fails(() => h.world.manualDrive(ada, 'ada-buggy', { pos: [6, NaN], heading: 0, energy_J: 10 }), 400, 'bad_input');
  fails(() => h.world.manualDrive(ada, 'ada-buggy', { pos: [6, 6], heading: 0, energy_J: -1 }), 400, 'bad_input');
  fails(() => h.world.manualDrive(ada, 'ada-buggy', { pos: [6, 6], heading: 'north', energy_J: 1 }), 400, 'bad_input');
  // Running a program: its wheels are the program's.
  h.world.command(ada, 'ada-buggy', { kind: 'go_to', pos: [40, 40] });
  await h.at(h.time + 2000);
  fails(() => h.world.manualDrive(ada, 'ada-buggy', { pos: [6, 6], heading: 0, energy_J: 10 }), 409, 'busy');
  h.world.stop(ada, 'ada-buggy');
  await h.at(h.time + 2000);
  const out = h.world.manualDrive(ada, 'ada-buggy', { pos: [12, 12], heading: 90, energy_J: 10000 });
  assert.deepEqual(out.thing.state.pos, [12, 12]);
  // Immediately trying to jump 80 m in 1 second is refused as too_fast.
  await h.at(h.time + 1000);
  fails(() => h.world.manualDrive(ada, 'ada-buggy', { pos: [92, 12], heading: 0, energy_J: 1e5 }), 409, 'too_fast');
  // Nothing was charged for the refusals.
  assert.equal(driveRows(h, 'ada-flat').length, 0);
});
