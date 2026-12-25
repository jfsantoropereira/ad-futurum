// Playtest fixes in the world engine that explain refusals and stops: C1, C6, C7, C8, C2, N6, N7, D3, N4, C9 (PLAYTEST.md).
import assert from 'node:assert/strict';
import test from 'node:test';
import { PUBLIC } from '../../shared/constants.js';
import { validateProgram, validAction } from '../../shared/sim/program.js';
import { actionProblem, meant, programProblem } from '../../shared/sim/explain.js';
import { EPOCH, harness, make } from './world-fixture.js';
import { legacyMarketRules } from './market-rules-fixture.js';

const site = 'jezero';

async function colony(t) {
  const h = await harness(t);
  const owner = h.player('Owner');
  h.plot(owner, [0, 0]);
  const buggy = h.design('starter-buggy.json');
  h.add(make('rover', owner, buggy, { pos: [10, 10] }));
  return { h, owner, buggy };
}

function refused(fn) {
  try { fn(); } catch (error) { return error; }
  assert.fail('expected a refusal');
}

test('C1: machine_command names the argument at fault, what was expected and what is allowed', async (t) => {
  const { h, owner } = await colony(t);
  const cmd = (action) => refused(() => h.world.command(owner, 'rover', action));
  let error = cmd({ kind: 'go_to', position: [5, 5] });
  assert.equal(error.message, 'bad_input');
  assert.equal(error.field, 'action.position');
  assert.match(error.reason, /did you mean pos\?/);
  assert.match(error.reason, /allowed: kind, pos/);
  error = cmd({ kind: 'goto', pos: [5, 5] });
  assert.equal(error.field, 'action.kind');
  assert.match(error.reason, /did you mean go_to\?/);
  assert.doesNotMatch(error.detail.allowed, /wait|load/);
  error = cmd({ kind: 'go_to', pos: [5] });
  assert.equal(error.field, 'action.pos');
  assert.match(error.reason, /\[x, z\]/);
  error = cmd({ kind: 'dig', from: [0, 0], to: [30, 0], depth_m: 0.2 });
  assert.equal(error.field, 'action.to');
  assert.equal(error.detail.max_span_m, 20);
  error = cmd({ kind: 'dig', from: [0, 0], to: [5, 0], depth_m: 3 });
  assert.equal(error.field, 'action.depth_m');
  assert.deepEqual(error.detail, { min: 0.005, max: 2, got: 3 });
  error = cmd({ kind: 'wait', seconds: 5 });
  assert.equal(error.field, 'action.kind');
  assert.match(error.reason, /programs only/);
  error = cmd({ kind: 'charge' });
  assert.equal(error.field, 'action.source');
  error = cmd({ kind: 'build', design_id: 'nope' });
  assert.equal(error.field, 'action.design_id');
  error = cmd({ kind: 'go_to', pos: [1, 1], on: { no_path: [{ kind: 'go_to', pos: [0, 0] }] } });
  assert.equal(error.field, 'action.on');
  error = cmd(undefined);
  assert.equal(error.field, 'action');
  error = refused(() => h.world.command(owner, 'Not An Id', { kind: 'go_to', pos: [1, 1] }));
  assert.equal(error.field, 'id');
});

test('C1: program_set names the step at fault and keeps its code', async (t) => {
  const { h, owner } = await colony(t);
  const set = (steps) => refused(() => h.world.program(owner, 'rover', steps));
  let error = set([{ kind: 'go_to', pos: [1, 1] }, { kind: 'go_to', pos: [2, 2] }, { kind: 'transfer', to: 'Bin!', seconds: 10 }]);
  assert.equal(error.message, 'bad_program');
  assert.equal(error.field, 'steps[2].to');
  error = set([{ kind: 'repeat', times: 3, steps: [{ kind: 'go_to', pos: [1, 1], on: { stuck: [{ kind: 'wait', seconds: 5 }] } }] }]);
  assert.equal(error.field, 'steps[0].steps[0].on.stuck');
  assert.match(error.reason, /allowed: blocked, no_path/);
  error = set([{ kind: 'if', condition: { kind: 'battery_low', fraction: 0.2 }, then: [{ kind: 'wait', seconds: 5 }] }]);
  assert.equal(error.field, 'steps[0].condition.kind');
  assert.match(error.reason, /did you mean battery_below\?/);
  error = set([{ kind: 'repeat', times: 20000, steps: [{ kind: 'wait', seconds: 5 }] }]);
  assert.equal(error.message, 'program_limit');
  assert.equal(error.field, 'steps[0].times');
  error = set([{ kind: 'build', design_id: '0123456789ab', extra: 1 }]);
  assert.equal(error.field, 'steps[0].extra');
  error = set([{ kind: 'dig', escape: [1, 1], on: { dig_blocked: [{ kind: 'wat', seconds: 2 }] } }]);
  assert.equal(error.field, 'steps[0].on.dig_blocked[0].kind');
  assert.match(error.reason, /did you mean wait\?/);
  error = set(undefined);
  assert.equal(error.field, 'steps');
  error = set([{ kind: 'deploy' }]);
  assert.match(error.reason, /machine_command/);
});

test('C1: the explainer agrees with the validators on every mutated step', () => {
  // The explainer must find a problem exactly where the validator refuses, and with the same code.
  const base = [
    { kind: 'go_to', pos: [1, 2] }, { kind: 'dump', pos: [1, 2], radius_m: 5 },
    { kind: 'dig', from: [0, 0], to: [4, 4], depth_m: 0.3, on_full: 'next', entry: 'west' },
    { kind: 'dig', from: [0, 0], to: [4, 4], height_m: -1 },
    { kind: 'stockpile', polygon: [[0, 0], [10, 0], [10, 10]], height_m: 3, feed: [0, 0] },
    { kind: 'grade', from: [0, 0], to: [10, 0], width_m: 4, heights: [0, 1], crossfall: 0.02, tolerance_m: 0.1, on_full: 'next' },
    { kind: 'sinter', from: [0, 0], to: [10, 0], width_m: 4, thickness_m: 0.1 },
    { kind: 'charge', source: 'bank', to_fraction: 0.8 }, { kind: 'discharge', to: 'bank', to_fraction: 0.3, order: 4 },
    { kind: 'wait', seconds: 5 }, { kind: 'transfer', to: 'bin', seconds: 60, order: 2 }, { kind: 'load', seconds: 30 },
    { kind: 'repeat', times: 3, steps: [{ kind: 'wait', seconds: 5 }] },
    { kind: 'repeat', until: { kind: 'hopper_full' }, steps: [{ kind: 'wait', seconds: 5 }] },
    { kind: 'if', condition: { kind: 'battery_below', fraction: 0.3 }, then: [{ kind: 'wait', seconds: 5 }], else: [{ kind: 'load', seconds: 5 }] },
  ];
  const values = [undefined, null, 0, -1, 0.001, 0.04, 1, 1.5, 3, 25, 31, 70, 250, 20001, 1e6, 'x', 'next', 'west', 'bank',
    [0], [1, 2], [0, 100], [[0, 0], [1, 1]], [[0, 0], [300, 0], [0, 5]], {}, { kind: 'hopper_empty' }, { kind: 'battery_below' }, [], [{ kind: 'wait', seconds: 0.5 }]];
  let seed = 7;
  const rand = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  let checked = 0, good = 0;
  for (const step of base) {
    const keys = [...new Set([...Object.keys(step), 'on', 'extra', 'pos', 'seconds', 'times', 'until'])];
    for (let i = 0; i < 300; i++) {
      const v = { ...step };
      for (let k = 1 + rand(2); k > 0; k--) {
        const key = keys[rand(keys.length)], value = values[rand(values.length)];
        if (value === undefined) delete v[key]; else v[key] = key === 'on' && rand(2) ? { [['no_path', 'full', 'oops'][rand(3)]]: value } : value;
      }
      const program = [v];
      const code = validateProgram(program), found = programProblem(program);
      assert.equal(found?.code ?? null, code, JSON.stringify(program) + ' ' + JSON.stringify(found));
      const ok = validAction(v, true);
      if (code === null) good++;
      assert.equal(actionProblem(v, 'action', { deploy: true }) === null, ok, JSON.stringify(v));
      checked++;
    }
  }
  assert.ok(checked > 3000 && good > 100 && checked - good > 1000, `${good} of ${checked} valid`);
});

test('C1: likely meanings', () => {
  assert.equal(meant('goto', ['go_to', 'dig']), 'go_to');
  assert.equal(meant('position', ['kind', 'pos']), 'pos');
  assert.equal(meant('depth', ['depth_m', 'height_m']), 'depth_m');
  assert.equal(meant('zzz', ['kind', 'pos']), null);
});

test('C6, C7: a target that can never serve is refused when the order arrives', async (t) => {
  const { h, owner, buggy } = await colony(t);
  const other = h.player('Other');
  h.plot(other, [300, 0]);
  const bank = h.design('battery-bank.json');
  h.add(make('bank', owner, bank, { kind: 'placement', pos: [-20, -20] }));
  h.add(make('rover2', owner, buggy, { pos: [20, -20] }));
  const cmd = (action) => refused(() => h.world.command(owner, 'rover', action));
  let error = cmd({ kind: 'transfer', to: 'bank', seconds: 30 });
  assert.equal(error.message, 'no_receiver');
  assert.equal(error.field, 'action.to');
  assert.equal(error.detail.hopper_m3, 0);
  error = cmd({ kind: 'transfer', to: 'ghost', seconds: 30 });
  assert.equal(error.message, 'no_receiver');
  assert.match(error.reason, /no thing ghost/);
  error = cmd({ kind: 'discharge', to: 'rover2' });
  assert.equal(error.message, 'no_receiver');
  assert.equal(error.field, 'action.to');
  error = cmd({ kind: 'charge', source: 'rover2' });
  assert.equal(error.message, 'no_charge');
  error = cmd({ kind: 'dig', from: [290, 0], to: [295, 5], depth_m: 0.2 });
  assert.equal(error.message, 'no_rights');
  assert.equal(error.field, 'action.from');
  assert.ok(error.detail.own_plot);
  error = cmd({ kind: 'dig', from: [55, 0], to: [70, 5], depth_m: 0.2 });
  assert.equal(error.field, 'action.to');
  error = cmd({ kind: 'dump', pos: [300, 0] });
  assert.equal(error.message, 'no_rights');
  assert.equal(error.field, 'action.pos');
  // Inside a program, at depth, a target that can never serve is refused too, and a step
  // with its own fallback is left to it.
  error = refused(() => h.world.program(owner, 'rover', [{ kind: 'go_to', pos: [5, 5] },
    { kind: 'repeat', times: 2, steps: [{ kind: 'transfer', to: 'bank', seconds: 30 }] }]));
  assert.equal(error.message, 'no_receiver');
  assert.equal(error.field, 'steps[1].steps[0].to');
  h.world.program(owner, 'rover', [{ kind: 'transfer', to: 'bank', seconds: 30, on: { no_receiver: [{ kind: 'go_to', pos: [5, 5] }] } }]);
  // What a program's later step may find changed is left to the planner: land landed or
  // bought, a thing not built yet.
  h.world.program(owner, 'rover', [{ kind: 'go_to', pos: [5, 5] }, { kind: 'dig', from: [300, 0], to: [305, 5], depth_m: 0.2 },
    { kind: 'dump', pos: [300, 0] }, { kind: 'transfer', to: 'not-built-yet', seconds: 30 }]);
  // A good target still goes through.
  h.world.command(owner, 'rover', { kind: 'charge', source: 'bank' });
  h.world.command(owner, 'rover', { kind: 'dig', from: [0, 0], to: [5, 5], depth_m: 0.2 });
});

test('C6: a build whose product can never be placed is refused when it arrives', async (t) => {
  const { h, owner } = await colony(t);
  const fab = make('fab', owner, h.design('fabricator.json'), { kind: 'placement', pos: [15, 15] });
  h.add(fab);
  const part = { type: 'box', material: 'concrete', size: [200, 0.2, 200] };
  const { makeDesign } = await import('../input.js');
  const huge = makeDesign({ name: 'Huge slab', kind: 'structure', parts: [part] });
  h.store.transaction(() => h.store.putDesign(owner.id, huge, true));
  let error = refused(() => h.world.program(owner, 'fab', [{ kind: 'build', design_id: huge.id }]));
  assert.equal(error.message, 'no_room');
  assert.equal(error.field, 'steps[0].design_id');
  assert.ok(error.detail.product_radius_m > error.detail.plot_side_m / 2);
  // A command runs at once: a design not saved is refused; a program may save it first.
  error = refused(() => h.world.command(owner, 'fab', { kind: 'build', design_id: '0123456789ab' }));
  assert.equal(error.message, 'design_not_found');
  assert.equal(error.status, 404);
  h.world.program(owner, 'fab', [{ kind: 'build', design_id: '0123456789ab' }]);
  error = refused(() => h.world.program(owner, 'rover', [{ kind: 'go_to', pos: [1, 1] }, { kind: 'build', design_id: huge.id }]));
  assert.equal(error.message, 'not_fabricator');
  assert.equal(error.field, 'steps[1].kind');
});

test('C1: reads and cursors name the argument at fault', async (t) => {
  const { h, owner } = await colony(t);
  const field = (fn) => { const error = refused(fn); assert.equal(error.message, 'bad_input'); assert.ok(error.reason); return error.field; };
  assert.equal(field(() => h.world.near(site, [1], 10)), 'pos');
  assert.equal(field(() => h.world.near(site, [1, 1], 500)), 'radius_m');
  assert.equal(field(() => h.world.changes(site, -1)), 'since');
  assert.equal(field(() => h.world.changes(site, 0, { pos: 'here' })), 'pos');
  assert.equal(field(() => h.world.scan(site, [0, 0], 99, 1)), 'count');
  assert.equal(field(() => h.world.scan(site, [0, 0], 9, 0.1)), 'spacing_m');
  assert.equal(field(() => h.world.snapshot(site, false, 'nonsense')), 'after');
  assert.equal(field(() => h.world.list(owner, 'Bad Cursor')), 'after');
  assert.equal(field(() => h.world.land.near(site, [0, 0], 5000)), 'radius_m');
});

test('C8: on_full in a machine_command is refused by name: it works in programs only', async (t) => {
  const { h, owner } = await colony(t);
  for (const action of [{ kind: 'dig', from: [0, 0], to: [4, 4], depth_m: 0.2, on_full: 'next' },
    { kind: 'grade', from: [0, 0], to: [10, 0], width_m: 4, on_full: 'next' }]) {
    const error = refused(() => h.world.command(owner, 'rover', action));
    assert.equal(error.message, 'bad_input');
    assert.equal(error.field, 'action.on_full');
    assert.match(error.reason, /programs only/);
  }
  // The same step in a program is taken.
  h.world.program(owner, 'rover', [{ kind: 'dig', from: [0, 0], to: [4, 4], depth_m: 0.2, on_full: 'next' }]);
});

test('throttled: a command refused for planning says how long until the share comes round', async (t) => {
  const { h, owner } = await colony(t);
  let error = null;
  for (let i = 0; i < 200 && !error; i++) {
    try { h.world.command(owner, 'rover', { kind: 'go_to', pos: [10 + (i % 7), 10] }); }
    catch (caught) { error = caught; }
  }
  assert.equal(error?.message, 'throttled');
  assert.ok(error.retryAfter > 0, String(error.retryAfter));
  // Whole seconds, as a Retry-After header has them, and the exact time beside them.
  const wait = error.detail.until_ms - h.time;
  assert.equal(error.retryAfter, Math.ceil(wait / 1000));
  h.time += wait - 1;
  assert.throws(() => h.world.command(owner, 'rover', { kind: 'go_to', pos: [12, 12] }), { message: 'throttled' });
  h.time += 1;
  h.world.command(owner, 'rover', { kind: 'go_to', pos: [12, 12] });
});

test('land_get: the limits say why there are no claims when claims are off', async (t) => {
  const { LAND, landLimits } = await import('../world-land.js');
  const h = await harness(t, { land: { ...LAND, claims_per_ship: 0 } });
  const { limits } = h.world.land.near(site, [0, 0], 100);
  assert.equal(limits.claims_per_ship, 0);
  assert.match(limits.claims_note, /claims are off.*plots.*landed ships/is);
  for (const key of ['plot_side_m', 'claim_area_m2', 'claim_lapse_ms', 'gap_m']) assert.equal(limits[key], LAND[key], key);
  assert.deepEqual(limits, landLimits({ ...LAND, claims_per_ship: 0 }));
  assert.ok(!Object.hasOwn(landLimits({ ...LAND, claims_per_ship: 2 }), 'claims_note'), 'no note when claims are on');
});

test('N4: land_get gives a plot\'s ship number as well as the order its ships landed in', async (t) => {
  const h = await harness(t);
  const owner = h.player('Ann');
  const second = h.store.ship(owner.id, 2), third = h.store.ship(owner.id, 3);
  assert.ok(second && third, 'an account holds three ships');
  const rect = (x) => [x, 0, x + 120, 120];
  h.world.landShips({ time: h.time, landings: [
    { ship_id: third.id, site, owner: { id: owner.id, name: owner.name }, rect: rect(0), things: [] },
  ] });
  h.world.landShips({ time: h.time, landings: [
    { ship_id: second.id, site, owner: { id: owner.id, name: owner.name }, rect: rect(400), things: [] },
  ] });
  const rows = h.world.land.near(site, [260, 60], 600).parcels.filter(({ kind }) => kind === 'plot');
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.deepEqual([byId.get('plot-' + third.id).ship_number, byId.get('plot-' + third.id).landing_order, byId.get('plot-' + third.id).ship], [3, 1, 1]);
  assert.deepEqual([byId.get('plot-' + second.id).ship_number, byId.get('plot-' + second.id).landing_order], [2, 2]);
  const mine = h.world.land.mine(owner).parcels.find(({ id }) => id === 'plot-' + second.id);
  assert.equal(mine.ship_number, 2);
});

test('D3: a rental that ends the lessor\'s program says so, and the rented machine\'s row names its lessor', async (t) => {
  const { makeMarket, makeMarketRuntime } = await import('../econ/market.js');
  let runtime;
  const h = await harness(t, {
    lessor: (id) => runtime?.lessor(id), socket: (...args) => runtime?.socket(...args),
    delivery: (...args) => runtime?.delivery(...args), owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    meter: (...args) => runtime.meter(...args),
    timers: { next: (skip) => runtime?.timers.next(skip), fire: (...args) => runtime.timers.fire(...args) },
    ownerChanged: (...args) => runtime?.ownerChanged(...args),
  });
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const market = makeMarket({ econ: h.store.econ, stage: h.world }).write;
  const lessor = h.player('Lessor'), renter = h.player('Renter');
  h.plot(lessor, [0, 0]);
  h.plot(renter, [-200, 0]);
  h.add(make('rover', lessor, h.shipped('starter-buggy.json'), { pos: [10, 10] }));
  h.world.program(lessor, 'rover', [{ kind: 'wait', seconds: 600 }]);
  await h.at(h.time + 1000);
  const listing = market.post(lessor, { kind: 'rent', thing: 'rover', max_sols: 1, price_J_per_sol: 0, deposit_J: 0 });
  market.take(renter, { id: listing.id, sols: 1 });
  const { thing } = h.world.get('rover');
  assert.equal(thing.status + '/' + thing.reason, 'stopped/owner_changed');
  assert.deepEqual(thing.outcome, { step: 'owner_changed', from_id: lessor.id, from_name: 'Lessor', to_id: renter.id, to_name: 'Renter', rental: 'rented_out' });
  assert.equal(thing.rented, true);
  assert.equal(thing.lessor_id, lessor.id);
  assert.equal(thing.lessor_name, 'Lessor');
  const listed = h.world.near(site, [10, 10], 5).things.find(({ thing: row }) => row.id === 'rover');
  assert.equal(listed.thing.lessor_name, 'Lessor');
});

test('D3: a command that replaces a running program says what it replaced', async (t) => {
  const { h, owner } = await colony(t);
  h.world.program(owner, 'rover', [{ kind: 'wait', seconds: 600 }]);
  await h.at(h.time + 1000);
  h.world.command(owner, 'rover', { kind: 'go_to', pos: [20, 20] });
  assert.deepEqual(h.world.get('rover', owner).thing.replaced, { time: h.time, by: 'machine_command', activity: 'wait' });
  await h.until(() => h.world.get('rover').thing.status === 'stopped', 120000, 1000);
  h.world.command(owner, 'rover', { kind: 'go_to', pos: [10, 10] });
  assert.equal(h.world.get('rover', owner).thing.replaced, undefined, 'nothing was running to replace');
});

test('C2, N6: a drive into a keep-out stops with what blocks it, its radius and the way to charge there', async (t) => {
  const { h, owner } = await colony(t);
  const bank = h.design('battery-bank.json');
  h.add(make('bank', owner, bank, { kind: 'placement', pos: [-20, -20] }));
  const row = h.world.get('bank').thing;
  assert.ok(row.keep_out_m > 0, 'the row shows the keep-out');
  assert.equal(h.world.near(site, [-20, -20], 5).things[0].thing.keep_out_m, row.keep_out_m);
  h.world.command(owner, 'rover', { kind: 'go_to', pos: [-20, -20] });
  await h.until(() => h.world.get('rover').thing.status === 'stopped', 120000, 1000);
  const { thing } = h.world.get('rover');
  assert.ok(['no_path', 'no_entry'].includes(thing.reason), thing.reason);
  assert.equal(thing.detail.blocker, 'bank');
  assert.equal(thing.detail.blocker_owner, 'Owner');
  assert.equal(thing.detail.keep_out_m, row.keep_out_m);
  assert.equal(thing.detail.inside_keep_out, true);
  assert.equal(thing.detail.charge_range_m, 5);
  assert.match(thing.detail.hint, /charge step with source bank/);
  assert.equal(thing.detail.nearest_clear.length, 2);
  // The nearest clear point is one a go_to reaches.
  h.world.command(owner, 'rover', { kind: 'go_to', pos: thing.detail.nearest_clear });
  await h.until(() => h.world.get('rover').thing.status === 'stopped', 120000, 1000);
  assert.equal(h.status('rover'), 'stopped/done');
  assert.equal(h.world.get('rover').thing.detail, undefined);
});

test('C2: a drive to another owner\'s closed plot names the plot and the nearest point outside it', async (t) => {
  const { h, owner } = await colony(t);
  const other = h.player('Other');
  const plot = h.plot(other, [200, 0]);
  h.world.command(owner, 'rover', { kind: 'go_to', pos: [200, 0] });
  await h.until(() => h.world.get('rover').thing.status === 'stopped', 300000, 1000);
  const { thing } = h.world.get('rover');
  assert.ok(['no_path', 'no_entry'].includes(thing.reason), thing.reason);
  assert.equal(thing.detail.parcel, plot.id);
  assert.equal(thing.detail.parcel_owner, 'Other');
  assert.ok(thing.detail.nearest_clear[0] < 140, JSON.stringify(thing.detail));
});

test('C2: dig_blocked says which lanes were passed over and why; no_charge says why', async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), sprout = h.design('starter-digger.json'), bank = h.design('battery-bank.json');
  h.plot(ann, [0, 0]);
  h.add(make('shed', ann, bank, { kind: 'placement', pos: [26, 0] }),
    make('west', ann, sprout, { pos: [40, 20], program: [{ kind: 'dig', from: [31.5, -1], to: [35, 1], depth_m: 0.03 }] }),
    make('flat', ann, sprout, { pos: [-40, 20], battery_Wh: 0 }));
  h.world.command(ann, 'flat', { kind: 'go_to', pos: [-30, 20] });
  await h.until(() => ['west', 'flat'].every((id) => h.world.get(id).thing.status === 'stopped'), 4 * 3600000, 30000);
  const west = h.world.get('west').thing;
  assert.equal(west.reason, 'dig_blocked');
  assert.ok(west.detail.lanes > 0, JSON.stringify(west.detail));
  const passed = ['lanes_shut', 'lanes_rock', 'lanes_too_hard', 'lanes_occupied', 'lanes_too_steep'].reduce((n, key) => n + west.detail[key], 0);
  assert.ok(passed > 0, JSON.stringify(west.detail));
  const flat = h.world.get('flat').thing;
  assert.equal(flat.reason, 'no_charge');
  assert.equal(flat.detail.why, 'the battery is empty');
});

test('N7: a machine that charges under floor_W is told the public reactors\' floor, with both numbers', async (t) => {
  const { h, owner } = await colony(t);
  const pub = h.player('PUBLIC');
  const { makeDesign } = await import('../input.js');
  const design = makeDesign({ name: 'Public reactor', kind: 'structure', parts: [{ type: 'reactor', power_w: 1000 }] });
  h.store.transaction(() => h.store.putDesign(pub.id, design, true));
  h.add(make('public-reactor', pub, design, { kind: 'placement', pos: [-300, 0] }));
  const slow = h.design('starter-buggy.json', (d) => {
    d.name = 'Slow charger';
    for (const part of d.parts) if (part.type === 'battery') part.size = part.size.map((v) => v * 0.15);
  });
  h.add(make('slow', owner, slow, { pos: [20, 20] }));
  const charge_W = slow.stats.perf.battery_max_W;
  assert.ok(charge_W > 0 && charge_W < PUBLIC.floor_W, String(charge_W));
  const error = refused(() => h.world.command(owner, 'slow', { kind: 'charge', source: 'public-reactor' }));
  assert.equal(error.message, 'no_charge');
  assert.deepEqual(error.detail, { thing: 'public-reactor', charge_W, floor_W: PUBLIC.floor_W });
});

test('C9: site_things and site_changes give compact rows when asked, and today\'s rows otherwise', async (t) => {
  const { h, owner } = await colony(t);
  const since = h.world.near(site, [0, 0], 10).seq;
  h.world.command(owner, 'rover', { kind: 'go_to', pos: [30, 10] });
  await h.at(h.time + 2000);
  const full = h.world.near(site, [10, 10], 64), compact = h.world.near(site, [10, 10], 64, { rows: 'compact' });
  const row = full.things.find(({ thing }) => thing.id === 'rover'), small = compact.things.find(({ thing }) => thing.id === 'rover');
  for (const key of ['plan', 'current', 'next', 'state']) {
    assert.ok(Object.hasOwn(row.thing, key), 'full has ' + key);
    assert.ok(!Object.hasOwn(small.thing, key), 'compact drops ' + key);
  }
  assert.deepEqual(small.state, row.state);
  assert.equal(small.thing.status, row.thing.status);
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length, JSON.stringify(compact).length + ' vs ' + JSON.stringify(full).length);
  const changes = h.world.changes(site, since), lean = h.world.changes(site, since, undefined, { rows: 'compact' });
  assert.ok(changes.events.some(({ things }) => things?.some((thing) => thing.plan)));
  assert.ok(!lean.events.some(({ things }) => things?.some((thing) => thing.plan)));
  assert.equal(lean.events.length, changes.events.length);
  assert.equal(refused(() => h.world.near(site, [0, 0], 10, { rows: 'tiny' })).field, 'rows');
});

test('C1 review: kinds named like Object.prototype members are refused, not crashed on', async (t) => {
  const { h, owner } = await colony(t);
  for (const kind of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
    const command = refused(() => h.world.command(owner, 'rover', { kind }));
    assert.equal(command.message, 'bad_input', kind);
    assert.equal(command.field, 'action.kind', kind);
    const program = refused(() => h.world.program(owner, 'rover', [{ kind }]));
    assert.equal(program.message, 'bad_program', kind);
    assert.equal(program.field, 'steps[0].kind', kind);
    const nested = refused(() => h.world.program(owner, 'rover', [{ kind: 'go_to', pos: [1, 1], on: { no_path: [{ kind }] } }]));
    assert.equal(nested.field, 'steps[0].on.no_path[0].kind', kind);
  }
  const condition = refused(() => h.world.program(owner, 'rover', [{ kind: 'if', condition: { kind: 'constructor' }, then: [{ kind: 'wait', seconds: 5 }] }]));
  assert.equal(condition.field, 'steps[0].condition.kind');
});

test('C1 review: a huge unknown word is not matched against every allowed one, nor echoed back whole', async (t) => {
  const { h, owner } = await colony(t);
  const word = 'x'.repeat(100000);
  const started = performance.now();
  const kind = refused(() => h.world.command(owner, 'rover', { kind: word }));
  const key = refused(() => h.world.command(owner, 'rover', { kind: 'go_to', pos: [1, 1], [word]: 1 }));
  const handler = refused(() => h.world.program(owner, 'rover', [{ kind: 'go_to', pos: [1, 1], on: { [word]: [{ kind: 'wait', seconds: 5 }] } }]));
  assert.ok(performance.now() - started < 500, `${Math.round(performance.now() - started)} ms`);
  for (const error of [kind, key, handler]) {
    assert.ok(error.reason.length < 600, String(error.reason.length));
    assert.ok(error.field.length < 200, String(error.field.length));
  }
  assert.equal(kind.field, 'action.kind');
});

test('C8 review: a command\'s allowed keys leave out on_full, and on_full on another kind is an unknown key', async (t) => {
  const { h, owner } = await colony(t);
  const dig = refused(() => h.world.command(owner, 'rover', { kind: 'dig', from: [0, 0], to: [4, 4], depth_m: 0.2, depth: 1 }));
  assert.equal(dig.field, 'action.depth');
  assert.doesNotMatch(dig.detail.allowed, /on_full/);
  assert.match(dig.reason, /did you mean depth_m\?/);
  const grade = refused(() => h.world.command(owner, 'rover', { kind: 'grade', from: [0, 0], to: [10, 0], width_m: 4, slope: 1 }));
  assert.doesNotMatch(grade.detail.allowed, /on_full/);
  const goTo = refused(() => h.world.command(owner, 'rover', { kind: 'go_to', pos: [1, 1], on_full: 'next' }));
  assert.equal(goTo.field, 'action.on_full');
  assert.doesNotMatch(goTo.reason, /programs only/);
  assert.match(goTo.reason, /unknown key for go_to/);
});

test('C9 review: a null options argument reads as none', async (t) => {
  const { h } = await colony(t);
  assert.ok(h.world.near(site, [0, 0], 32, null).things.length > 0);
  assert.ok(Array.isArray(h.world.changes(site, 0, undefined, null).events));
});

test('C2 review: a crossing given up for want of battery says so, not the battery\'s detail alone', async (t) => {
  legacyMarketRules(t);
  const { makeMarket, makeMarketRuntime } = await import('../econ/market.js');
  let runtime;
  const h = await harness(t, { socket: (...a) => runtime?.socket(...a) ?? null, owed: (...a) => runtime?.bankFloor(...a) ?? 0, meter: (...a) => runtime?.meter(...a) });
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const seller = h.player('Seller'), buyer = h.player('Buyer');
  const plot = h.plot(seller, [0, 0]);
  h.world.land.open(seller, plot.id, false);
  h.plot(buyer, [-200, 0]);
  const storage = h.design('battery-bank.json');
  h.add(make('bank', seller, storage, { kind: 'placement', pos: [0, 0], battery_Wh: 5000 }),
    make('buyer-bank', buyer, storage, { kind: 'placement', pos: [-200, 0], battery_Wh: 5000 }),
    make('visitor', buyer, h.design('starter-buggy.json'), { pos: [-80, 0], battery_Wh: 6 }));
  makeMarket({ econ: h.store.econ, world: h.world, stage: h.world }).write.socket(seller, { bank: 'bank', price: 375 });
  h.world.command(buyer, 'visitor', { kind: 'charge', source: 'bank' });
  await h.until(() => h.world.get('visitor').thing.status === 'stopped', 600000, 2000);
  const { thing } = h.world.get('visitor');
  assert.equal(thing.reason, 'no_entry');
  assert.match(thing.detail.why, /may cross but not stop on/);
  assert.equal(thing.detail.parcel, plot.id);
  assert.equal(thing.detail.because, 'no_charge');
  assert.equal(thing.detail.because_why, 'the battery is empty');
});

test('C2 review: the blocker named is the same whatever order things were added in', async (t) => {
  const named = [];
  for (const order of [['z-bank', 'a-bank'], ['a-bank', 'z-bank']]) {
    await t.test(order.join(' then '), async (t) => {
      const { h, owner } = await colony(t);
      const bank = h.design('battery-bank.json');
      // Two keep-outs both over the target, and two the same distance along the way to another.
      const at = { 'z-bank': [1, 40], 'a-bank': [-1, 40] };
      for (const id of order) h.add(make(id, owner, bank, { kind: 'placement', pos: at[id] }));
      h.world.command(owner, 'rover', { kind: 'go_to', pos: [0, 40] });
      await h.until(() => h.world.get('rover').thing.status === 'stopped', 120000, 1000);
      named.push(h.world.get('rover').thing.detail.blocker);
    });
  }
  assert.deepEqual(named, ['a-bank', 'a-bank']);
});

test('C2 review: the own plot named beside a no_rights is the same whatever order plots were granted in', async (t) => {
  const named = [];
  for (const order of [[[-200, 0], [200, 0]], [[200, 0], [-200, 0]]]) {
    await t.test(JSON.stringify(order), async (t) => {
      const h = await harness(t);
      const owner = h.player('Owner');
      const ids = order.map((pos) => h.plot(owner, pos).id);
      h.add(make('rover', owner, h.design('starter-buggy.json'), { pos: [-200, 10] }));
      // Halfway between the two plots: the same gap to each.
      const error = refused(() => h.world.command(owner, 'rover', { kind: 'dig', from: [-2, -2], to: [2, 2], depth_m: 0.2 }));
      named.push([error.detail.own_plot, [...ids].sort()[0]]);
    });
  }
  for (const [plot, lowest] of named) assert.equal(plot, lowest);
});

test('C2 review: no_entry names the plot it may not stop on, open or closed, before anything on the way', async (t) => {
  const { h, owner } = await colony(t);
  const other = h.player('Other');
  const open = h.plot(other, [200, 0]), closed = h.plot(other, [0, 200]);
  h.world.land.open(other, open.id, true);
  const bank = h.design('battery-bank.json');
  // A bank of the owner's own on the straight line to the closed plot.
  h.add(make('bank', owner, bank, { kind: 'placement', pos: [10, 60] }),
    make('bin', owner, h.design('fabricator.json'), { kind: 'placement', pos: [0, 220] }));
  const go = async (action) => {
    h.world.command(owner, 'rover', action);
    await h.until(() => h.world.get('rover').thing.status === 'stopped', 300000, 1000);
    return h.world.get('rover').thing;
  };
  let thing = await go({ kind: 'go_to', pos: [200, 0] });
  assert.equal(thing.reason, 'no_entry');
  assert.equal(thing.detail.parcel, open.id);
  assert.equal(thing.detail.parcel_open, true);
  thing = await go({ kind: 'go_to', pos: [10, 200] });
  assert.equal(thing.reason, 'no_entry');
  assert.equal(thing.detail.parcel, closed.id);
  assert.equal(thing.detail.parcel_open, false);
  assert.equal(thing.detail.blocker, undefined);
  // An own bin standing on another owner's closed plot: every side of it is refused.
  const hauler = make('hauler', owner, h.design('hauler.json'), { pos: [-20, 20], time: h.time });
  hauler.state.soil = [0, 1];
  h.add(hauler);
  h.world.command(owner, 'hauler', { kind: 'transfer', to: 'bin', seconds: 600 });
  await h.until(() => h.world.get('hauler').thing.status === 'stopped', 300000, 1000);
  thing = h.world.get('hauler').thing;
  assert.equal(thing.reason, 'no_entry');
  assert.equal(thing.detail.parcel, closed.id);
  assert.notEqual(thing.detail.blocker, 'bin');
  assert.notEqual(thing.detail.inside_keep_out, true);
});

test('N4 review: a plot keeps its ship number when it changes hands, and the number is looked up once', async (t) => {
  const h = await harness(t);
  const owner = h.player('Ann'), buyer = h.player('Bob');
  const second = h.store.ship(owner.id, 2);
  h.world.landShips({ time: h.time, landings: [{ ship_id: second.id, site, owner: { id: owner.id, name: owner.name }, rect: [0, 0, 120, 120], things: [] }] });
  const lookups = { n: 0 };
  for (const name of ['ship', 'shipHold']) {
    const original = h.store[name];
    if (typeof original === 'function') h.store[name] = (...args) => { lookups.n++; return original(...args); };
  }
  const row = () => h.world.land.near(site, [60, 60], 100).parcels.find(({ id }) => id === 'plot-' + second.id);
  assert.equal(row().ship_number, 2);
  const first = lookups.n;
  row();
  assert.equal(lookups.n, first, 'no lookup the second time');
  h.world.setParcelOwner('plot-' + second.id, buyer, h.time);
  assert.equal(row().owner.id, buyer.id);
  assert.equal(row().ship_number, 2, 'a sold plot keeps the number of the ship that landed it');
});

test('D3 review: replaced names the step that was running, goes with the program, and is shown to the owner only', async (t) => {
  const { h, owner } = await colony(t);
  h.world.program(owner, 'rover', [{ kind: 'go_to', pos: [12, 12] }, { kind: 'wait', seconds: 600 }]);
  await h.until(() => h.world.get('rover').state.activity === 'wait', 120000, 1000);
  h.world.program(owner, 'rover', [{ kind: 'go_to', pos: [20, 20] }]);
  assert.equal(h.world.get('rover', owner).thing.replaced.activity, 'wait', 'what was running');
  assert.equal(h.world.get('rover').thing.replaced, undefined, 'not shown to others');
  assert.equal(h.world.near(site, [10, 10], 30).things.find(({ thing }) => thing.id === 'rover').thing.replaced, undefined);
  await h.until(() => h.world.get('rover').thing.status === 'stopped', 120000, 1000);
  assert.equal(h.status('rover'), 'stopped/done');
  assert.equal(h.world.get('rover', owner).thing.replaced, undefined, 'cleared when the program that replaced it ends');
});

test('C2/D3 review: keep_out_m and the rental show the same in snapshots, changes and reads', async (t) => {
  const { makeMarket, makeMarketRuntime } = await import('../econ/market.js');
  let runtime;
  const h = await harness(t, {
    lessor: (id) => runtime?.lessor(id), socket: (...args) => runtime?.socket(...args),
    delivery: (...args) => runtime?.delivery(...args), owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    meter: (...args) => runtime.meter(...args),
    timers: { next: (skip) => runtime?.timers.next(skip), fire: (...args) => runtime.timers.fire(...args) },
    ownerChanged: (...args) => runtime?.ownerChanged(...args),
  });
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const market = makeMarket({ econ: h.store.econ, stage: h.world }).write;
  const lessor = h.player('Lessor'), renter = h.player('Renter');
  h.plot(lessor, [0, 0]);
  h.plot(renter, [-200, 0]);
  const since = h.world.near(site, [0, 0], 10).seq;
  const { makeDesign } = await import('../input.js');
  const shed = makeDesign({ name: 'Shed', kind: 'structure', parts: [{ type: 'box', material: 'concrete', size: [2, 2, 2] }] });
  h.store.transaction(() => h.store.putDesign(lessor.id, shed, true));
  h.add(make('bank', lessor, h.design('battery-bank.json'), { kind: 'placement', pos: [-20, 0] }),
    make('shed', lessor, shed, { kind: 'placement', pos: [20, 0] }),
    make('rover', lessor, h.shipped('starter-buggy.json'), { pos: [10, 10] }));
  const listing = market.post(lessor, { kind: 'rent', thing: 'rover', max_sols: 1, price_J_per_sol: 0, deposit_J: 0 });
  market.take(renter, { id: listing.id, sols: 1 });
  const snapshot = JSON.parse(h.world.snapshot(site, true, '', [0, 0], 64));
  const rowOf = (id) => snapshot.things.find((row) => (row.thing ?? row).id === id);
  const flat = (row) => row.thing ?? row;
  for (const id of ['bank', 'shed']) {
    assert.equal(flat(rowOf(id)).keep_out_m, h.world.get(id).thing.keep_out_m, id + ' in the snapshot');
  }
  assert.equal(flat(rowOf('rover')).rented, true, 'rented in the snapshot');
  assert.equal(flat(rowOf('rover')).lessor_name, 'Lessor');
  const added = h.world.changes(site, since).events.flatMap(({ things = [] }) => things);
  assert.ok(added.some((row) => row.id === 'shed' && row.keep_out_m === h.world.get('shed').thing.keep_out_m), 'keep_out_m in the changes');
});

test('C6 review: a refusal gives a target\'s numbers only when the caller may read its design', async (t) => {
  const { h, owner } = await colony(t);
  const other = h.player('Other');
  h.plot(other, [200, 0]);
  const { makeDesign } = await import('../input.js');
  const secret = makeDesign({ name: 'Secret cart', kind: 'machine', parts: [
    { type: 'box', material: 'aluminum', size: [1, 0.2, 0.6] },
    { type: 'battery', chem: 'lfp', size: [0.3, 0.1, 0.3], pos: [0, 0.2, 0] }] });
  h.store.transaction(() => h.store.putDesign(other.id, secret, false));
  h.add(make('secret', other, secret, { pos: [200, 10] }));
  // A design in the world may be read by anyone, unless a moderator has hidden it.
  const readable = refused(() => h.world.command(owner, 'rover', { kind: 'charge', source: 'secret' }));
  assert.equal(typeof readable.detail.battery_Wh, 'number');
  h.store.transaction(() => h.store.hideDesign(secret.id, true));
  const error = refused(() => h.world.command(owner, 'rover', { kind: 'charge', source: 'secret' }));
  assert.equal(error.message, 'no_charge');
  for (const key of ['battery_Wh', 'solar_W', 'reactor_W']) assert.equal(Object.hasOwn(error.detail, key), false, key);
  assert.equal(error.detail.kind, 'machine');
  const discharge = refused(() => h.world.command(owner, 'rover', { kind: 'discharge', to: 'secret' }));
  assert.equal(Object.hasOwn(discharge.detail, 'battery_Wh'), false);
  // The caller's own things, and things of published designs, still give their numbers.
  const own = refused(() => h.world.command(owner, 'rover', { kind: 'charge', source: 'rover' }));
  assert.equal(typeof own.detail.battery_Wh, 'number');
});

// Item 10: the planner's own stops and their details, reached by programs that arrive
// with the machine (as a layout seeds them) or by targets that change after arrival.
test('C2 runtime: no_charge at a public reactor (N7), from a machine, and an empty bank\'s charger_empty', async (t) => {
  const { h, owner } = await colony(t);
  const pub = h.player('PUBLIC');
  const { makeDesign } = await import('../input.js');
  const reactor = makeDesign({ name: 'Public reactor', kind: 'structure', parts: [{ type: 'reactor', power_w: 1000 }] });
  h.store.transaction(() => h.store.putDesign(pub.id, reactor, true));
  const slow = h.design('starter-buggy.json', (d) => {
    d.name = 'Slow charger';
    for (const part of d.parts) if (part.type === 'battery') part.size = part.size.map((v) => v * 0.15);
  });
  const buggy = h.design('starter-buggy.json'), bank = h.design('battery-bank.json');
  h.add(make('public-reactor', pub, reactor, { kind: 'placement', pos: [-300, 0] }),
    make('empty-bank', owner, bank, { kind: 'placement', pos: [-30, -30], battery_Wh: 0 }),
    make('slow', owner, slow, { pos: [-280, 20], battery_Wh: slow.stats.perf.battery_Wh / 4, program: [{ kind: 'charge', source: 'public-reactor' }] }),
    make('wrong', owner, buggy, { pos: [20, -20], program: [{ kind: 'charge', source: 'rover' }] }),
    make('hungry', owner, buggy, { pos: [-30, -22], battery_Wh: buggy.stats.perf.battery_Wh / 4 }));
  h.world.command(owner, 'hungry', { kind: 'charge', source: 'empty-bank' });
  await h.until(() => ['slow', 'wrong'].every((id) => h.world.get(id).thing.status === 'stopped') &&
    h.status('hungry') === 'waiting/charger_empty', 600000, 2000);
  const slowRow = h.world.get('slow').thing;
  assert.equal(slowRow.reason, 'no_charge');
  assert.deepEqual([slowRow.detail.charge_W, slowRow.detail.floor_W], [slow.stats.perf.battery_max_W, PUBLIC.floor_W]);
  const wrong = h.world.get('wrong').thing;
  assert.equal(wrong.reason, 'no_charge');
  assert.match(wrong.detail.why, /neither a bank nor a generator/);
  const hungry = h.world.get('hungry').thing;
  assert.equal(hungry.waiting.detail.source, 'empty-bank');
  assert.equal(hungry.waiting.detail.stored_J, 0);
});

test('C2 runtime: no_rights for a dig and a dump off the owner\'s land, and no_entry standing on another\'s plot', async (t) => {
  const { h, owner } = await colony(t);
  const other = h.player('Other');
  const theirs = h.plot(other, [300, 0]);
  const digger = h.design('starter-digger.json');
  const loaded = make('tipper', owner, digger, { pos: [40, 40], program: [{ kind: 'dump', pos: [300, 0] }] });
  loaded.state.soil = [0, 0.2];
  h.add(make('digger', owner, digger, { pos: [40, -40], program: [{ kind: 'dig', from: [290, -5], to: [295, 0], depth_m: 0.2 }] }),
    loaded,
    make('trespasser', owner, digger, { pos: [300, 10], program: [{ kind: 'dig', from: [0, 0], to: [4, 4], depth_m: 0.2 }] }));
  await h.until(() => ['digger', 'tipper', 'trespasser'].every((id) => h.world.get(id).thing.status === 'stopped'), 600000, 2000);
  const dig = h.world.get('digger').thing;
  assert.equal(dig.reason, 'no_rights');
  assert.ok(dig.detail.own_plot && Number.isFinite(dig.detail.x0_m), JSON.stringify(dig.detail));
  const dump = h.world.get('tipper').thing;
  assert.equal(dump.reason, 'no_rights');
  assert.deepEqual(dump.detail.pos, [300, 0]);
  assert.ok(dump.detail.sides_tried > 0 && dump.detail.sides_tried === dump.detail.sides_off_your_land, JSON.stringify(dump.detail));
  const trespasser = h.world.get('trespasser').thing;
  assert.equal(trespasser.reason, 'no_entry');
  assert.match(trespasser.detail.standing_on, /another owner's land/);
  assert.equal(trespasser.detail.parcel, theirs.id);
  // It names the fix, and a point off the plot to drive to.
  assert.match(trespasser.detail.hint, /go_to your own land/);
  assert.equal(trespasser.detail.nearest_clear.length, 2);
  assert.ok(trespasser.detail.nearest_clear[0] < 240 || trespasser.detail.nearest_clear[0] > 360 || Math.abs(trespasser.detail.nearest_clear[1]) > 60, JSON.stringify(trespasser.detail));
});

test('C2 runtime: dump_full says what was tried', { timeout: 120000 }, async (t) => {
  const { h, owner } = await colony(t);
  const digger = h.design('starter-digger.json');
  // A pile two metres across takes a few loads and no more.
  h.add(make('small-pile', owner, digger, { pos: [-40, -40], program: [{ kind: 'repeat', until: { kind: 'battery_below', fraction: 0 }, steps: [
    { kind: 'dig', from: [-36, -42], to: [-30, -38], depth_m: 0.5, on_full: 'next' }, { kind: 'dump', pos: [-40, -30], radius_m: 2 }] }] }));
  await h.until(() => h.world.get('small-pile').thing.status === 'stopped', 4 * 3600000, 30000);
  const { thing } = h.world.get('small-pile');
  assert.equal(thing.reason, 'dump_full');
  assert.deepEqual([thing.detail.pos, thing.detail.radius_m], [[-40, -30], 2]);
  assert.ok(thing.detail.sides_tried > 0);
});

test('D3 runtime: a rental\'s return ends the renter\'s program and says returned; a command names its order', async (t) => {
  const { makeMarket, makeMarketRuntime } = await import('../econ/market.js');
  let runtime;
  const h = await harness(t, {
    lessor: (id) => runtime?.lessor(id), socket: (...args) => runtime?.socket(...args),
    delivery: (...args) => runtime?.delivery(...args), owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    meter: (...args) => runtime.meter(...args),
    timers: { next: (skip) => runtime?.timers.next(skip), fire: (...args) => runtime.timers.fire(...args) },
    ownerChanged: (...args) => runtime?.ownerChanged(...args),
  });
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const market = makeMarket({ econ: h.store.econ, stage: h.world }).write;
  const lessor = h.player('Lessor'), renter = h.player('Renter');
  h.plot(lessor, [0, 0]);
  h.plot(renter, [-200, 0]);
  const digger = h.shipped('starter-digger.json');
  h.add(make('rover', lessor, digger, { pos: [10, 10] }), make('bin', renter, h.design('fabricator.json'), { kind: 'placement', pos: [-200, 0] }));
  const listing = market.post(lessor, { kind: 'rent', thing: 'rover', max_sols: 1, price_J_per_sol: 0, deposit_J: 0 });
  market.take(renter, { id: listing.id, sols: 1 });
  h.world.program(renter, 'rover', [{ kind: 'wait', seconds: 3600 }]);
  await h.at(h.time + 1000);
  // A command for an order replacing the running program says which order.
  h.world.command(renter, 'rover', { kind: 'transfer', to: 'bin', seconds: 60, order: 5 });
  assert.equal(h.world.get('rover', renter).thing.replaced.order, 5);
  h.world.program(renter, 'rover', [{ kind: 'repeat', until: { kind: 'battery_below', fraction: 0 }, steps: [{ kind: 'wait', seconds: 3600 }] }]);
  await h.until(() => h.world.get('rover').thing.owner.id === lessor.id, 2 * 90000000, 600000);
  const { thing } = h.world.get('rover');
  assert.equal(thing.owner.id, lessor.id, 'returned');
  assert.equal(thing.reason, 'owner_changed');
  assert.deepEqual([thing.outcome.from_id, thing.outcome.to_id, thing.outcome.rental], [renter.id, lessor.id, 'returned']);
  assert.equal(thing.rented, undefined);
});

test('C2: a command refused for a machine standing on another owner\'s land says so and names the plot', async (t) => {
  const { h, owner } = await colony(t);
  const other = h.player('Other');
  const theirs = h.plot(other, [300, 0]);
  h.add(make('trespasser', owner, h.design('starter-digger.json'), { pos: [300, 10] }));
  const error = refused(() => h.world.command(owner, 'trespasser', { kind: 'dig', from: [0, 0], to: [4, 4], depth_m: 0.2 }));
  assert.equal(error.message, 'no_entry');
  assert.equal(error.field, 'action.kind');
  assert.match(error.reason, /single go_to/);
  assert.equal(error.detail.parcel, theirs.id);
});

test('C2 review 3: the parcel a stop names is the one that refuses the machine: footprint, lessor, lowest ID', async () => {
  const { Land } = await import('../world-land.js');
  const { refusingParcel } = await import('../world-actions.js');
  const land = new Land('jezero', 'founder');
  const plot = (id, owner, rect) => land.add({ id, kind: 'plot', owner: { id: owner, name: owner }, rect, open: false });
  plot('plot-z', 'other', [100, -60, 220, 60]);
  plot('plot-a', 'third', [100, 0, 220, 120]);
  plot('plot-lessor', 'lessor', [-220, -60, -100, 60]);
  const model = { radius_m: 2, structure_radius_m: 2, stowed_radius_m: 2 };
  const site = { land, things: new Map(), model: () => model, lessor: (id) => id === 'rented' ? 'lessor' : null };
  const machine = (id, pos) => ({ id, kind: 'machine', deployed: true, owner: { id: 'me' }, state: { pos } });
  // Centre a metre outside the plot, footprint over its edge.
  assert.equal(refusingParcel(site, machine('m', [99, -30]), model, [99, -30])?.id, 'plot-z');
  // Where two overlap, the lower ID, whatever order they were added in.
  assert.equal(refusingParcel(site, machine('m', [150, 30]), model, [150, 30])?.id, 'plot-a');
  // A rented machine on its lessor's plot is not refused there.
  assert.equal(refusingParcel(site, machine('rented', [-150, 0]), model, [-150, 0]), null);
  assert.equal(refusingParcel(site, machine('m', [-150, 0]), model, [-150, 0])?.id, 'plot-lessor');
});

test('D3 review 3: a program replaced before it was planned says waiting, not a step kind', async (t) => {
  const { h, owner } = await colony(t);
  h.world.program(owner, 'rover', [{ kind: 'go_to', pos: [20, 20], on: { no_path: [{ kind: 'wait', seconds: 5 }] } }]);
  h.world.command(owner, 'rover', { kind: 'go_to', pos: [12, 12] });
  assert.equal(h.world.get('rover', owner).thing.replaced.activity, 'waiting');
});

test('Round 4, 1: an approach that finds no side says which sides it tried and what kept it from each', async (t) => {
  const { h, owner } = await colony(t);
  const bank = h.design('battery-bank.json');
  const { makeDesign } = await import('../input.js');
  // A wide placement a metre off the bank's centre: its keep-out covers every side of the bank.
  const box = { type: 'box', material: 'concrete', size: [0.2, 0.2, 0.2] };
  const wall = makeDesign({ name: 'Wall', kind: 'structure', parts: [{ ...box, pos: [-18, 0, 0] }, { ...box, pos: [18, 0, 0] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, wall, true));
  h.add(make('vault', owner, bank, { kind: 'placement', pos: [-30, -30], battery_Wh: 0 }),
    make('wall', owner, wall, { kind: 'placement', pos: [-29, -30] }));
  h.world.command(owner, 'rover', { kind: 'discharge', to: 'vault' });
  await h.until(() => h.world.get('rover').thing.status === 'stopped', 120000, 1000);
  const { thing } = h.world.get('rover');
  assert.ok(['no_path', 'no_entry'].includes(thing.reason), thing.reason);
  assert.equal(thing.detail.sides.length, 16);
  for (const side of thing.detail.sides) {
    assert.equal(side.pos.length, 2);
    assert.equal(side.blocked_by, 'keep_out', JSON.stringify(side));
    assert.equal(side.blocker, 'wall');
  }
});

test('Round 4, 6: banks() lists an owner\'s banks at a site with what they hold, by id', async (t) => {
  const { h, owner } = await colony(t);
  const other = h.player('Other');
  h.plot(other, [300, 0]);
  const bank = h.design('battery-bank.json'), capacity = bank.stats.perf.battery_Wh;
  h.add(make('z-bank', owner, bank, { kind: 'placement', pos: [-30, -30], battery_Wh: capacity / 2 }),
    make('a-bank', owner, bank, { kind: 'placement', pos: [30, -30], battery_Wh: capacity / 4 }),
    make('their-bank', other, bank, { kind: 'placement', pos: [300, 0] }));
  const rows = h.world.banks(site, owner.id);
  assert.deepEqual(rows.map(({ id }) => id), ['a-bank', 'z-bank']);
  assert.deepEqual(rows[0].pos, [30, -30]);
  assert.equal(rows[0].name, 'a-bank');
  assert.ok(Math.abs(rows[0].capacity_J - capacity * 3600) < 1);
  assert.ok(Math.abs(rows[1].stored_J - capacity * 3600 / 2) < capacity * 36, String(rows[1].stored_J));
  const total = rows.reduce((sum, row) => sum + row.stored_J, 0);
  assert.ok(Math.abs(total - h.world.bankEnergy(site, h.time, owner.id).get(owner.id)) < 1e-3);
  assert.deepEqual(h.world.banks(site, 'nobody'), []);
});

test('Review 4.4: whether a charger is in reach is judged on the exact distances, not the rounded ones', async () => {
  const { nearestSource } = await import('../world-actions.js');
  const bank = { id: 'bank', kind: 'placement', deployed: true, design_id: 'b', owner: { id: 'me' }, state: { pos: [10.04, 0] } };
  const site = { power: new Map([['me', { banks: new Map([['bank', 1]]), generators: new Map() }]]), things: new Map([['bank', bank]]),
    model: () => ({ radius_m: 4, structure_radius_m: 4, stowed_radius_m: 4 }) };
  const machine = { id: 'm', kind: 'machine', deployed: true, owner: { id: 'me' }, state: { pos: [0, 0] } };
  // Reach 0.96 + 4 + 5 = 9.96 m; the bank is 10.04 m away. Rounded, both read 10.0.
  const near = nearestSource(site, machine, { radius_m: 0.96, structure_radius_m: 0.96, stowed_radius_m: 0.96 }, [0, 0]);
  assert.equal(near.nearest_source_m, near.reach_m);
  assert.equal(near.in_reach, false);
  bank.state.pos = [9.9, 0];
  assert.equal(nearestSource(site, machine, { radius_m: 0.96 }, [0, 0]).in_reach, true);
});
