// Power between owners (docs/ECONOMY.md, Slice 2): the public reactors, the
// rounds of a steady charge, `discharge` into the owner's bank, and the floor
// at what others own.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { ECON, PUBLIC } from '../../shared/constants.js';
import { marsTime, solStart } from '../../shared/marstime.js';
import { validateProgram } from '../../shared/sim/program.js';
import { SLEEP_FRACTION } from '../../shared/sim/state.js';
import { loadTerrainModel } from '../../shared/terrain/node.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { digest, EPOCH, forever, harness, make, readMeter, sameDigest } from './world-fixture.js';

const sol = marsTime(EPOCH).sol + 1, boundary = solStart(sol);
const mJ = (Wh) => Math.round(Wh * 3600000);
const sum = (rows, kind) => rows.reduce((total, row) => total + (row.kind === kind ? row.mJ : 0), 0);
const battery = (h, id) => h.world.get(id).state.battery_Wh;
const leg = (h, id) => h.world.get(id).thing.current;
/** Watts a machine is being sent now, or 0. */
const taking = (h, id) => { const s = leg(h, id); return s?.kind === 'charge' ? (s.power.generation_Wh + s.power.storage_Wh) * 3600000 / (s.t1 - s.t0) : 0; };
const near = (actual, expected, by, label) => assert.ok(Math.abs(actual - expected) <= by, `${label}: ${actual} vs ${expected}`);
const use = ['idle', 'drive', 'dig', 'dump', 'grade', 'sinter', 'transfer', 'discharge'];

/** A site with a public reactor at the origin and players who each have a plot away from it. */
async function commons(t, names, options = {}) {
  const h = await harness(t, options);
  const pub = h.store.ensurePublic(), reactor = h.design('reactor-unit.json'), buggy = h.design('starter-buggy.json');
  const players = names.map((name, i) => {
    const player = h.player(name);
    h.plot(player, [1000, i * 300]);
    return player;
  });
  const charge = (to_fraction) => [{ kind: 'charge', source: 'reactor', ...(to_fraction && { to_fraction }) }];
  // Machines stand in a ring, in charge range of the reactor.
  const at = (i) => [200 * Math.cos(i), 200 * Math.sin(i)];
  return { h, pub, reactor, buggy, players, charge, at, source: make('reactor', pub, reactor, { kind: 'placement' }) };
}

test('PUBLIC is a reserved player like FOUNDER: its name is taken, and it has no ship and no key', async (t) => {
  const h = await harness(t);
  const pub = h.store.ensurePublic();
  assert.equal(pub.name, PUBLIC.name);
  assert.deepEqual(h.store.ensurePublic(), pub);
  for (const name of ['PUBLIC', 'public', 'Public']) {
    assert.equal(h.store.nameTaken(name), true);
    assert.throws(() => h.player(name), /name_taken/);
  }
  assert.equal(h.store.accountByName('PUBLIC'), undefined);
  assert.equal(h.store.ship(pub.id, 1), undefined);
});

test('a public reactor splits a round equally between owners, then between an owner’s machines, and gives back what one cannot take', async (t) => {
  const { h, pub, reactor, buggy, players: [ann, bob, cy, dee], charge, at, source } = await commons(t, ['Ann', 'Bob', 'Cy', 'Dee'], { withMeter: true });
  const small = h.design('starter-buggy.json', (design) => {
    design.name = 'Small buggy';
    design.parts.find((part) => part.type === 'battery').size = [0.1, 0.1, 0.1];
  });
  // A placement that could ask: a computer, a link and a battery.
  const hut = h.design('reactor-unit.json', (design) => {
    design.name = 'Hut';
    design.parts = [...design.parts.filter((part) => part.type !== 'reactor'), { type: 'battery', chem: 'lfp', size: [0.5, 0.5, 0.5], pos: [0, 1, 0] }];
  });
  const out = PUBLIC.max_output_W, ownerCap = PUBLIC.per_owner_cap_W, cap = small.stats.perf.battery_max_W;
  assert.ok(reactor.stats.perf.reactor_W === 40000 && out === 6000 && cap > PUBLIC.floor_W && cap < ownerCap && cap < out / 4);
  h.add(source,
    make('ann-1', ann, buggy, { pos: at(0), battery_Wh: 100, program: charge(PUBLIC.max_charge_fraction) }),
    make('ann-2', ann, buggy, { pos: at(0.1), battery_Wh: 100, program: charge(PUBLIC.max_charge_fraction) }),
    make('bob-1', bob, buggy, { pos: at(0.2), battery_Wh: 100, program: charge(PUBLIC.max_charge_fraction) }),
    make('cy-1', cy, small, { pos: at(0.3), battery_Wh: 10, program: charge(PUBLIC.max_charge_fraction) }),
    // Never a placement, and the exhibit's own power stays the exhibit's.
    make('ann-hut', ann, hut, { kind: 'placement', pos: at(0.4), battery_Wh: 0, program: charge() }),
    make('exhibit', h.founder, reactor, { kind: 'placement', pos: [0, 2000] }),
    make('ann-3', ann, buggy, { pos: [0, 2000 + 200], battery_Wh: 100, program: [{ kind: 'charge', source: 'exhibit' }] }));
  await h.at(EPOCH + 15000);
  assert.equal(h.status('ann-hut'), 'stopped/no_charge');
  assert.equal(battery(h, 'ann-hut'), 0);
  assert.equal(h.status('ann-3'), 'stopped/no_charge');
  // Cy's machine takes all it can; Ann and Bob each hit the per-owner cap, and Ann's cap splits across her two machines.
  near(taking(h, 'cy-1'), cap, 1, 'the small machine');
  near(taking(h, 'bob-1'), ownerCap, 1, 'one owner, one machine at per-owner cap');
  near(taking(h, 'ann-1'), ownerCap / 2, 1, 'one owner, two machines');
  near(taking(h, 'ann-2'), ownerCap / 2, 1, 'one owner, two machines');
  // A fourth owner comes: it waits for the round under way and then shares the remainder below the per-owner cap.
  h.add(make('dee-1', dee, buggy, { pos: at(0.5), battery_Wh: 100, program: charge(PUBLIC.max_charge_fraction) }));
  await h.until(() => taking(h, 'dee-1') > 0, 400000, 10000);
  near(taking(h, 'dee-1'), (out - cap) / 3, 1, 'the newcomer');
  near(taking(h, 'ann-1'), (out - cap) / 6, 1, 'after the newcomer');
  near(taking(h, 'bob-1'), (out - cap) / 3, 1, 'after the newcomer');
  // Cy's machine reaches the 50% cap and leaves; its share goes back to the other three owners up to the reactor cap.
  await h.until(() => h.status('cy-1') === 'stopped/done', 3600000, 10000);
  await h.at(h.time + 10000);
  near(taking(h, 'bob-1') + taking(h, 'dee-1') + taking(h, 'ann-1') + taking(h, 'ann-2'), out, 1, 'all of the capped reactor');
  near(taking(h, 'ann-1'), out / 6, 1, 'without the small machine');
  near(small.stats.perf.battery_Wh * PUBLIC.max_charge_fraction - battery(h, 'cy-1'), 0, PUBLIC.floor_W * 10 / 3600, 'at the 50% cap within a floor round');

  for (const id of ['ann-1', 'ann-2', 'bob-1', 'dee-1']) h.world.stop(h.world.get(id).thing.owner, id);
  const rows = readMeter(h.dir).filter((row) => row.kind !== 'idle' || row.thing_id !== 'ann-3');
  const made = rows.filter((row) => row.owner_id === pub.id);
  // The reactor's meter is PUBLIC's; the machines' charging is their owners', and the two agree.
  assert.equal(sum(made, 'generated'), sum(made, 'direct') + sum(made, 'curtailed'));
  assert.equal(sum(made, 'direct'), sum(rows, 'charge_in') + sum(rows, 'charge_loss'));
  near(sum(rows, 'charge_in'), sum(made, 'direct') * ECON.transfer_efficiency, 8, 'the tenth lost');
  assert.ok(rows.every((row) => row.mJ >= 0 && row.ms >= 0));
  assert.deepEqual([...new Set(rows.filter((row) => row.kind === 'charge_in').map((row) => row.owner_id))].sort(),
    [ann.id, bob.id, cy.id, dee.id].sort());
});

test('an owner counts at a public reactor only while a machine of theirs can take floor_W', async (t) => {
  const { h, buggy, players: [ann, bob], charge, at, source } = await commons(t, ['Ann', 'Bob']);
  const full = buggy.stats.perf.battery_Wh, tiny = h.design('starter-buggy.json', (design) => {
    design.name = 'Tiny buggy';
    design.parts.find((part) => part.type === 'battery').size = [0.05, 0.05, 0.05];
  });
  assert.ok(tiny.stats.perf.battery_max_W < PUBLIC.floor_W);
  h.add(source,
    // Half a watt-hour short of the 50% cap is less than floor_W for a round: the step is done.
    make('topped', ann, buggy, { pos: at(0), battery_Wh: full * PUBLIC.max_charge_fraction - 0.5,
      program: [...charge(PUBLIC.max_charge_fraction), { kind: 'go_to', pos: [220, 30] }] }),
    make('slow', ann, tiny, { pos: at(0.1), battery_Wh: 1, program: charge() }),
    make('bob-1', bob, buggy, { pos: at(0.2), battery_Wh: 100, program: charge(PUBLIC.max_charge_fraction) }));
  await h.at(EPOCH + 15000);
  assert.equal(h.status('slow'), 'stopped/no_charge');
  assert.notEqual(leg(h, 'topped')?.kind, 'charge');
  near(taking(h, 'bob-1'), PUBLIC.per_owner_cap_W, 1, 'the only owner asking, capped at per_owner_cap_W');
  await h.until(() => h.status('topped') === 'stopped/done', 120000);
  near(h.world.get('topped').state.pos[0], 220, 0.01, 'the next step ran');
});

test('a steady charge is a few long legs, the same legs however the clock is stepped or the server restarted', async (t) => {
  const end = boundary + 3600000;
  const run = async (stepped) => {
    const legs = new Map();
    const { h, buggy, players: [ann, bob], charge, at, source } = await commons(t, ['Ann', 'Bob'],
      { start: boundary - 600000, withMeter: true, onMeter: (rows, charges) => { for (const c of charges) legs.set(c.thing_id, (legs.get(c.thing_id) ?? 0) + 1); } });
    const truck = h.design('starter-truck.json'), bank = h.design('battery-bank.json');
    const bobStart = buggy.stats.perf.battery_Wh * 0.42;
    h.add(source, make('ann-1', ann, truck, { pos: at(0), battery_Wh: 100, program: charge(PUBLIC.max_charge_fraction) }),
      // Ann's own bank, and a second machine that fills from it and then gives some back.
      make('ann-bank', ann, bank, { kind: 'placement', pos: [1000, 0], battery_Wh: 500000 }),
      make('ann-2', ann, buggy, { pos: [1007, 0], battery_Wh: 2000, program: [{ kind: 'charge', source: 'ann-bank' },
        { kind: 'discharge', to: 'ann-bank', to_fraction: 0.5 }, { kind: 'charge', source: 'ann-bank', to_fraction: 0.8 }] }));
    const steps = stepped ? [-590000, -333333, -1, 0, 41, 123456, 1000000, 2222222] : [];
    for (const elapsed of steps) {
      await h.at(boundary + elapsed);
      if (elapsed === 41) h.add(make('bob-1', bob, buggy, { pos: at(0.2), battery_Wh: bobStart, program: charge(PUBLIC.max_charge_fraction) }));
      h.close();
      await h.open();
    }
    if (!stepped) {
      await h.at(boundary + 41);
      h.add(make('bob-1', bob, buggy, { pos: at(0.2), battery_Wh: bobStart, program: charge(PUBLIC.max_charge_fraction) }));
    }
    await h.at(end);
    assert.equal(h.status('bob-1'), 'stopped/done');
    assert.equal(h.status('ann-2'), 'stopped/done');
    h.close();
    return { rows: digest(h.dir), legs };
  };
  const straight = await run(false), stepped = await run(true);
  sameDigest(straight.rows, stepped.rows, 'steady charges under stepping and restarts');
  // An hour and ten minutes of charging at the reactor: ten-second legs would be over four hundred.
  assert.ok(straight.legs.get('ann-1') > 5 && straight.legs.get('ann-1') < 40, 'legs: ' + straight.legs.get('ann-1'));
  assert.ok(straight.rows.meter.some((row) => row.includes('"discharge"')) && straight.rows.meter.some((row) => row.includes('"deposit_loss"')));
});

test('a Pup approaches its bank from the far side of the landed Starship', async (t) => {
  const provider = (await loadTerrainModel('jezero')).provider();
  for (const kind of ['charge', 'discharge']) await t.test(kind, async (t) => {
    const h = await harness(t, { provider, withMeter: true });
    const owner = h.player('Owner');
    const ship = h.design('starship.json'), bank = h.design('battery-bank.json');
    const fold = h.design('fold-array.json'), pup = h.shipped('starter-buggy.json');
    // Jezero landing spot 2 before the layout fix. The nearest charge point
    // is inside the Starship's keep-out.
    const things = [
      { id: 'ship', design_id: ship.id, pos: [996, -3550], heading: 180 },
      { id: 'bank', design_id: bank.id, pos: [1005, -3537], heading: -90 },
      ...[[978, -3592], [943.5, -3592], [909, -3592], [978, -3589]].map((pos, i) =>
        ({ id: 'fold-' + i, design_id: fold.id, pos, heading: 180 })),
      { id: 'pup', design_id: pup.id, pos: [1006, -3562], heading: -90 },
    ];
    assert.deepEqual(h.world.landShips({ time: h.time, landings: [
      { ship_id: 'home', site: 'jezero', owner, rect: [890, -3610, 1010, -3490], things },
    ] }).landed, ['home']);

    h.world.command(owner, 'pup', kind === 'charge' ? { kind, source: 'bank', to_fraction: 0.9 }
      : { kind, to: 'bank', to_fraction: 0.1 });
    await h.until(() => leg(h, 'pup')?.kind === kind || h.status('pup').startsWith('stopped/'), 480000, 1000);
    const running = leg(h, 'pup');
    assert.equal(running?.kind, kind, h.status('pup'));
    await h.at(running.t1);
    const input = kind === 'charge' ? 'charge_in' : 'deposit';
    assert.ok(sum(readMeter(h.dir), input) > 0);
  });
});

test('discharge gives the battery to the owner’s bank at nine tenths, across a sol boundary, and the audit finds every identity', async (t) => {
  let h = null;
  h = await harness(t, { start: boundary - 300000, meter: (rows, charges) => h.store.econ.meter(rows, charges) });
  const ann = h.player('Ann'), bob = h.player('Bob'), buggy = h.design('starter-buggy.json'), bank = h.design('battery-bank.json');
  const supply = h.design('reactor-unit.json', (design) => {
    design.name = 'Small reactor';
    design.parts.find((part) => part.type === 'reactor').power_w = 2000;
  });
  h.plot(ann, [0, 0]);
  h.plot(bob, [0, 300]);
  const full = buggy.stats.perf.battery_Wh, room = bank.stats.perf.battery_Wh;
  const things = [
    make('bank', ann, bank, { kind: 'placement', battery_Wh: room / 2 }),
    make('giver', ann, buggy, { pos: [7, 0], program: [{ kind: 'discharge', to: 'bank', to_fraction: 0.2 }] }),
    // The default is the sleep floor.
    make('floor', ann, buggy, { pos: [0, 7], program: [{ kind: 'discharge', to: 'bank' }] }),
    // A bank with room for a kilowatt-hour, and a reactor that would fill it too.
    make('brim', bob, bank, { kind: 'placement', pos: [0, 300], battery_Wh: room - 1000 }),
    make('bob-reactor', bob, supply, { kind: 'placement', pos: [40, 300] }),
    make('spill', bob, buggy, { pos: [7, 300], program: [{ kind: 'discharge', to: 'brim', on: { full: [{ kind: 'go_to', pos: [7, 320] }] } }] }),
    // Not into another owner's bank, and the exhibit's machines keep what they carry.
    make('stranger', bob, buggy, { pos: [0, 240], program: [{ kind: 'discharge', to: 'bank' }] }),
    make('exhibit-bank', h.founder, bank, { kind: 'placement', pos: [0, -300], battery_Wh: 0 }),
    make('exhibit', h.founder, buggy, { pos: [7, -300], program: [{ kind: 'discharge', to: 'exhibit-bank' }] }),
  ];
  h.add(things);
  const levels = (site) => new Map(site === 'jezero' ? things.map(({ id }) => [id, battery(h, id) * 3600]) : []);
  const mark = markEconomy({ econ: h.store.econ, world: h.world, time: h.time, levels });
  await h.at(boundary - 290000);
  assert.equal(h.status('stranger'), 'stopped/no_receiver');
  assert.equal(h.status('exhibit'), 'stopped/no_receiver');
  assert.equal(leg(h, 'giver').kind, 'discharge');
  // A client's reading of the row is the server's.
  const before = battery(h, 'giver');
  await h.at(boundary - 200000);
  assert.ok(battery(h, 'giver') < before && battery(h, 'bank') > room / 2);
  // Unsettled and settled add up to the same: nothing is written by a read.
  const open = h.world.energyNow('jezero', h.time);
  assert.ok(sum(open, 'discharge') > 0 && sum(open, 'deposit') > 0);
  await h.until(() => h.status('giver') === 'stopped/done', 900000, 1000);
  near(battery(h, 'giver'), full * 0.2, 0.2, 'down to the fraction asked');
  assert.ok(h.time > boundary, 'the discharge crossed the sol boundary');
  await h.at(boundary + 3600000);
  for (const id of ['giver', 'floor']) assert.equal(h.status(id), 'stopped/done');
  // The bank was full before the machine was empty: it stopped giving, and its `on` carried on.
  near(h.world.get('spill').state.pos[1], 320, 0.01, 'the fallback for a full bank');
  assert.ok(battery(h, 'spill') > full * 0.5);
  assert.ok(battery(h, 'brim') <= room && battery(h, 'brim') > room - 0.01, 'the bank is full and no more: ' + battery(h, 'brim'));
  for (const thing of things) if (thing.kind === 'machine') h.world.stop(thing.owner, thing.id);
  near(battery(h, 'floor'), full * SLEEP_FRACTION, 1e-6, 'down to the sleep floor and no further');

  const violations = auditEconomy({ econ: h.store.econ, world: h.world, time: h.time, levels, since: mark });
  assert.deepEqual([...violations], []);
  assert.deepEqual(violations.skipped, []);
  const rows = [...h.store.econ.meterRows()];
  assert.ok(rows.every((row) => row.mJ >= 0 && row.ms >= 0));
  // Exactly: what the machines gave is what the banks kept and what was lost, in each sol.
  for (const day of [sol - 1, sol]) {
    const part = rows.filter((row) => row.sol === day);
    assert.ok(sum(part, 'discharge') > 0, 'a discharge in sol ' + day);
    assert.equal(sum(part, 'discharge'), sum(part, 'deposit') + sum(part, 'deposit_loss'));
    near(sum(part, 'deposit'), sum(part, 'discharge') * ECON.transfer_efficiency, 3, 'nine tenths kept');
  }
  // Every battery: its change is what the meter says went in less what went out.
  for (const thing of things) {
    const part = rows.filter((row) => row.thing_id === thing.id), delta = mJ(battery(h, thing.id)) - mJ(thing.state.battery_Wh);
    if (thing.kind === 'machine') assert.equal(delta, sum(part, 'charge_in') - use.reduce((total, kind) => total + sum(part, kind), 0), thing.id);
    else if (thing.id !== 'bob-reactor') assert.equal(delta, sum(part, 'stored') + sum(part, 'deposit') - sum(part, 'discharged'), thing.id);
  }
  // Bob's generation while his bank was being filled by his machine: all of it accounted for.
  const bobs = rows.filter((row) => row.owner_id === bob.id);
  assert.equal(sum(bobs, 'generated'), sum(bobs, 'stored') + sum(bobs, 'store_loss') + sum(bobs, 'curtailed') + sum(bobs, 'direct'));
  assert.ok(sum(bobs, 'curtailed') > 0);
  // Ann's account is the energy in her bank: the discharge made money, at nine tenths.
  near(h.world.bankEnergy('jezero', h.time).get(ann.id), (room / 2) * 3600 + sum(rows.filter((row) => row.thing_id === 'bank'), 'deposit') / 1000, 0.002, 'the account');
});

test('a discharge step is validated: a bank ID, and a fraction no lower than the sleep floor', () => {
  assert.equal(validateProgram([{ kind: 'discharge', to: 'bank' }]), null);
  assert.equal(validateProgram([{ kind: 'discharge', to: 'bank', to_fraction: SLEEP_FRACTION, on: { full: [{ kind: 'wait', seconds: 5 }] } }]), null);
  for (const step of [{ kind: 'discharge' }, { kind: 'discharge', to: 'bank', to_fraction: 0.01 }, { kind: 'discharge', to: 'bank', to_fraction: 2 },
    { kind: 'discharge', to: 'Bank!' }, { kind: 'discharge', to: 'bank', source: 'bank' }]) assert.equal(validateProgram([step]), 'bad_program', JSON.stringify(step));
});

test('machines are never granted storage that would take their owner’s banks, together, below what others own in them', async (t) => {
  const owes = new Map();
  const h = await harness(t, { withMeter: true, owed: (owner, site) => site === 'jezero' ? owes.get(owner) ?? 0 : 0 });
  const ann = h.player('Ann'), bob = h.player('Bob'), truck = h.design('starter-truck.json'), bank = h.design('battery-bank.json');
  h.plot(ann, [0, 0]);
  h.plot(bob, [0, 300]);
  // Ann's two banks hold 30 kWh between them, and 25 kWh of that is other people's.
  owes.set(ann.id, 25000 * 3600);
  const charge = (source) => [{ kind: 'charge', source }];
  h.add(make('a', ann, bank, { kind: 'placement', battery_Wh: 20000 }), make('b', ann, bank, { kind: 'placement', pos: [0, 40], battery_Wh: 10000 }),
    make('ann-1', ann, truck, { pos: [7, 0], battery_Wh: 100, program: charge('a') }),
    make('ann-2', ann, truck, { pos: [-7, 0], battery_Wh: 100, program: charge('a') }),
    make('ann-3', ann, truck, { pos: [7, 40], battery_Wh: 100, program: charge('b') }),
    // Bob owes nobody: his machine empties his bank.
    make('c', bob, bank, { kind: 'placement', pos: [0, 300], battery_Wh: 10000 }),
    make('bob-1', bob, truck, { pos: [7, 300], battery_Wh: 100, program: charge('c') }));
  const held = () => h.world.bankEnergy('jezero', h.time).get(ann.id);
  for (let elapsed = 5000; elapsed <= 1200000; elapsed += 5000) {
    await h.at(EPOCH + elapsed);
    assert.ok(held() >= 25000 * 3600, `at ${elapsed / 1000} s Ann's banks hold ${held()} J`);
  }
  // All that was free was granted, and no more.
  near(held(), 25000 * 3600, 1, 'the floor');
  assert.ok(battery(h, 'a') + battery(h, 'b') >= 25000);
  const got = ['ann-1', 'ann-2', 'ann-3'].reduce((total, id) => total + battery(h, id) - 100, 0);
  assert.ok(got > 5000 * 0.85 && got < 5000 * ECON.transfer_efficiency, 'the three machines took the free 5 kWh between them: ' + got);
  for (const id of ['ann-1', 'ann-2', 'ann-3']) assert.equal(h.world.get(id).thing.reason, 'charger_empty');
  assert.ok(battery(h, 'c') < 1e-6 && battery(h, 'bob-1') > 100 + 10000 * 0.85);
  // The debt is paid off: the machines carry on.
  owes.delete(ann.id);
  await h.at(EPOCH + 1500000);
  assert.ok(held() < 20000 * 3600);
});

test('a kill in the middle of a turn that meters a public charge and a discharge leaves nothing of it, and the replay is the same', { timeout: 120000 }, async (t) => {
  const setup = async () => {
    const { h, buggy, players: [ann], charge, at, source } = await commons(t, ['Ann'], { withMeter: true });
    const bank = h.design('battery-bank.json');
    h.add(source, make('ann-1', ann, buggy, { pos: at(0), battery_Wh: 100, program: charge(0.05) }),
      make('bank', ann, bank, { kind: 'placement', pos: [1000, 0], battery_Wh: 1000 }),
      make('ann-2', ann, buggy, { pos: [1007, 0], program: [{ kind: 'discharge', to: 'bank', to_fraction: 0.9 }, { kind: 'charge', source: 'bank' }] }));
    return h;
  };
  const end = EPOCH + 180000, reference = await setup(), killed = await setup();
  await reference.at(EPOCH);
  await reference.at(end);
  reference.close();
  await killed.at(EPOCH);
  killed.close();
  const before = digest(killed.dir);
  const child = new URL('./world-child.mjs', import.meta.url);
  const pid = spawn(process.execPath, [child.pathname, killed.dir, String(EPOCH), String(end), '--mid-meter'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { if (pid.exitCode === null && pid.signalCode === null) pid.kill('SIGKILL'); });
  const exited = once(pid, 'exit');
  const [line] = await Promise.race([once(pid.stdout, 'data'), exited]);
  assert.match(String(line), /in meter transaction/);
  pid.kill('SIGKILL');
  await exited;
  sameDigest(before, digest(killed.dir), 'the uncommitted turn');
  await killed.open(EPOCH + 10001);
  await killed.at(end);
  killed.close();
  const replay = digest(killed.dir);
  sameDigest(digest(reference.dir), replay, 'replay after the kill');
  assert.ok(replay.meter.some((row) => row.includes('"deposit"')) && replay.charges.length > 1);
});

test('a charge ends when each leg is planned a little after the last, and a machine left asking is not topped up every round', async (t) => {
  const legs = new Map();
  const h = await harness(t, { withMeter: true, onMeter: (rows, charges) => { for (const c of charges) legs.set(c.thing_id, (legs.get(c.thing_id) ?? 0) + 1); } });
  const ann = h.player('Ann'), buggy = h.shipped('starter-buggy.json'), bank = h.design('battery-bank.json'), reactor = h.design('reactor-unit.json');
  const pub = h.store.ensurePublic(), full = buggy.stats.perf.battery_Wh;
  h.plot(ann, [0, 0]);
  h.add(make('bank', ann, bank, { kind: 'placement', battery_Wh: 500000 }), make('reactor', pub, reactor, { kind: 'placement', pos: [0, 1000] }),
    make('once', ann, buggy, { pos: [7, 0], battery_Wh: full * 0.5, program: [{ kind: 'charge', source: 'bank', to_fraction: 0.6 }] }),
    make('public', ann, buggy, { pos: [0, 1200], battery_Wh: full * 0.38, program: [{ kind: 'charge', source: 'reactor', to_fraction: 0.4 }] }),
    // Stands at the bank and asks again every few seconds, for ever.
    make('asking', ann, buggy, { pos: [-7, 0], battery_Wh: full * 0.5, program: forever([{ kind: 'charge', source: 'bank', to_fraction: 0.6 }, { kind: 'wait', seconds: 5 }]) }),
    make('giver', ann, buggy, { pos: [0, 7], program: [{ kind: 'discharge', to: 'bank', to_fraction: 0.9 }] }));
  // The live scheduler: a job is taken up some time after it is due, milliseconds or, on a
  // loaded host, seconds. Here, whatever came due since the last step is planned at this
  // one, as a read just before it makes it: up to half a round late.
  const idle = [];
  for (let time = EPOCH + 3300; time <= EPOCH + 1800000; time += 3300 + time % 1900) {
    h.time = time;
    h.world.get('once');
    await h.at(time);
    idle.push(leg(h, 'once')?.kind === 'charge');
  }
  for (const id of ['once', 'public', 'giver']) assert.equal(h.status(id), 'stopped/done', id);
  // Done at the first leg's end that found it within a round's idle draw of the target, and never begun again.
  const last = idle.lastIndexOf(true);
  assert.ok(last > 0 && last < 60, 'the charge from the bank ended after ' + last + ' steps');
  assert.ok(legs.get('once') < 12 && legs.get('public') < 30, `legs: ${legs.get('once')} from the bank, ${legs.get('public')} at the reactor`);
  // Half an hour of asking every five seconds is one charge and a top-up every five minutes or so, not one every round.
  assert.ok(legs.get('asking') >= legs.get('once') && legs.get('asking') < 30, 'legs of the machine left asking: ' + legs.get('asking'));
  assert.ok(battery(h, 'asking') > full * 0.59 && battery(h, 'asking') <= full * 0.6);
});

test('a charge to full ends on a clock that plans every leg half a round late', async (t) => {
  // The soak's clock: five-second steps, so a job due on a round's start is taken up 4.83 s into the
  // round. A leg sized to fill the battery over the whole round then falls short every time.
  const legs = new Map();
  const h = await harness(t, { withMeter: true, onMeter: (rows, charges) => { for (const c of charges) legs.set(c.thing_id, (legs.get(c.thing_id) ?? 0) + 1); } });
  const ann = h.player('Ann'), paver = h.design('paver.json'), bank = h.design('battery-bank.json'), full = paver.stats.perf.battery_Wh;
  h.plot(ann, [0, 0]);
  h.add(make('bank', ann, bank, { kind: 'placement' }),
    make('paver', ann, paver, { pos: [9, 0], battery_Wh: full - 3000, program: [{ kind: 'charge', source: 'bank' }, { kind: 'go_to', pos: [9, 20] }] }));
  for (let time = EPOCH + 4830; time <= EPOCH + 1200000 && h.status('paver') !== 'stopped/done'; time += 5000) {
    h.time = time;
    h.world.get('paver');
    await h.at(time);
  }
  assert.equal(h.status('paver'), 'stopped/done');
  assert.ok(h.time < EPOCH + 300000 && legs.get('paver') < 12, `done after ${(h.time - EPOCH) / 1000} s and ${legs.get('paver')} legs`);
  near(h.world.get('paver').state.pos[1], 20, 0.01, 'and on to the next step');
});
