// The two halves of docs/ECONOMY.md together: the real world metering into the
// real store, and the audit and the reads over what that leaves.
import assert from 'node:assert/strict';
import test from 'node:test';
import { marsTime, solStart } from '../../shared/marstime.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { makeEconReads } from '../econ/reads.js';
import { makeDesign } from '../input.js';
import { EPOCH, harness, make } from './world-fixture.js';

const sol = marsTime(EPOCH).sol + 1, boundary = solStart(sol);

async function colony(t) {
  // The world is given the store's own meter, as server/index.js gives it.
  let h = null;
  h = await harness(t, { start: boundary - 20000, meter: (rows, charges) => h.store.econ.meter(rows, charges) });
  const ada = h.player('Ada'), bo = h.player('Bo'), founder = h.founder;
  h.plot(ada, [0, 0]);
  h.plot(bo, [150, 0]);
  const bank = h.design('battery-bank.json'), panels = h.design('solar-array.json'), buggy = h.design('starter-buggy.json');
  const reactor = makeDesign({ format: 'adf/0', name: 'Test reactor', kind: 'structure', parts: [{ type: 'reactor', power_w: 1000, pos: [0, 1, 0] }] });
  h.store.transaction(() => h.store.putDesign(founder.id, reactor, true));
  const charge = buggy.stats.perf.battery_Wh;
  const things = [
    // Ada: a full bank, an empty one, sun and a reactor, and a buggy that charges from the bank and drives.
    make('ada-full', ada, bank, { kind: 'placement', pos: [0, 0] }),
    make('ada-fill', ada, bank, { kind: 'placement', pos: [-50, 0], battery_Wh: 0 }),
    make('ada-panels', ada, panels, { kind: 'placement', pos: [0, 50] }),
    make('ada-reactor', ada, reactor, { kind: 'placement', pos: [50, 0] }),
    make('ada-buggy', ada, buggy, { pos: [7, 0], battery_Wh: charge * 0.5,
      program: [{ kind: 'charge', source: 'ada-full', to_fraction: 0.7 }, { kind: 'go_to', pos: [7, -12] }, { kind: 'go_to', pos: [7, 0] },
        { kind: 'charge', source: 'ada-full', to_fraction: 0.9 }] }),
    make('ada-idle', ada, buggy, { pos: [20, 20], battery_Wh: charge * 0.8 }),
    // Bo: no bank, so the reactor serves the buggy directly.
    make('bo-reactor', bo, reactor, { kind: 'placement', pos: [100, 0] }),
    make('bo-buggy', bo, buggy, { pos: [107, 0], battery_Wh: charge * 0.1, program: [{ kind: 'charge', source: 'bo-reactor', to_fraction: 0.2 }] }),
    // The exhibit: metered like anyone, and no account.
    make('founder-bank', founder, bank, { kind: 'placement', pos: [0, 150], battery_Wh: bank.stats.perf.battery_Wh / 2 }),
    make('founder-reactor', founder, reactor, { kind: 'placement', pos: [50, 150] }),
  ];
  h.add(things);
  const levels = (site) => new Map(site === 'jezero' ? things.map(({ id }) => [id, h.world.get(id).state.battery_Wh * 3600]) : []);
  const audit = (more) => auditEconomy({ econ: h.store.econ, world: h.world, time: h.time, levels, ...more });
  const mark = () => markEconomy({ econ: h.store.econ, world: h.world, time: h.time, levels });
  const stop = () => { for (const thing of things) if (thing.kind === 'machine') h.world.stop(thing.owner, thing.id); };
  return { h, ada, bo, founder, things, bank, audit, mark, stop };
}

test('a run of the real world over two sol boundaries leaves a meter the audit finds sound', async (t) => {
  const { h, audit, mark, stop } = await colony(t);
  const start = mark();
  await h.at(boundary + 3600000);
  await h.at(solStart(sol + 1) + 7 * 3600000);
  // Every plan closed: nothing is left unsettled in an earlier sol.
  stop();
  const violations = audit({ since: start });
  assert.deepEqual([...violations], []);
  assert.deepEqual(violations.skipped, []);
  const meter = h.store.econ.meterStats();
  assert.ok(meter.rows > 100 && !meter.failed, JSON.stringify(meter));
  const kinds = new Set([...h.store.econ.meterRows()].map(({ kind }) => kind));
  for (const kind of ['generated', 'stored', 'store_loss', 'curtailed', 'direct', 'discharged', 'charge_in', 'charge_loss', 'drive', 'idle']) assert.ok(kinds.has(kind), kind + ' was metered');
});

test('the reads over a real world: energy by sol adds up, and accounts are the players’ bank energy', async (t) => {
  const { h, ada, bo, founder, bank, audit } = await colony(t);
  const econ = h.store.econ, reads = makeEconReads({ econ, stage: h.world });
  await h.at(boundary + 5 * 3600000);
  assert.deepEqual([...audit()].filter(({ check }) => !['battery', 'bank'].includes(check)), []);

  const site = reads.siteEnergy('jezero');
  assert.deepEqual(site.sols.map(({ sol: s, open }) => [s, open]), [[sol, true], [sol - 1, false]]);
  for (const day of site.sols) {
    const { kinds } = day, J = (kind) => kinds[kind]?.J ?? 0;
    // What was generated went somewhere, to the millijoule.
    assert.ok(Math.abs(J('generated') - J('stored') - J('store_loss') - J('curtailed') - J('direct')) < 0.0015, 'sol ' + day.sol);
    assert.ok(day.generated_J > 0 && day.used_J > 0);
  }
  // The present sol is the settled rows and the world's unsettled ones, each once.
  const stored = [...econ.meterRows()].filter((row) => row.site === 'jezero' && row.sol === sol);
  const unsettled = h.world.energyNow('jezero', h.time);
  const total = (kind) => [...stored, ...unsettled].reduce((sum, row) => sum + (row.kind === kind ? row.mJ : 0), 0) / 1000;
  assert.ok(unsettled.length > 0);
  for (const kind of Object.keys(site.sols[0].kinds)) assert.equal(site.sols[0].kinds[kind].J, total(kind), kind);

  const buggy = reads.machineEnergy('ada-buggy');
  assert.equal(buggy.site, 'jezero');
  const all = buggy.sols.reduce((sum, day) => ({ in: sum.in + (day.kinds.charge_in?.J ?? 0), loss: sum.loss + (day.kinds.charge_loss?.J ?? 0), drive: sum.drive + (day.kinds.drive?.J ?? 0) }), { in: 0, loss: 0, drive: 0 });
  assert.ok(all.drive > 0 && all.in > 0);
  assert.ok(Math.abs(all.in - 9 * all.loss) < 0.01, 'nine tenths of what was sent arrived');
  // A thing the world holds and the meter has nothing for yet is found, with nothing to show.
  assert.deepEqual(reads.machineEnergy('founder-bank').site, 'jezero');
  // Its recharges: at the bank, in order, and together they are all of its charging.
  const { recharges } = reads.machineRecharges('ada-buggy');
  t.diagnostic(`ada-buggy: ${recharges.length} recharges, ${recharges.map(({ t0, t1 }) => (t1 - t0) / 1000 + ' s').join(', ')}`);
  // Two charge steps in its program: two recharges, however many rounds each was planned in.
  assert.ok(recharges.length === 2 && recharges.every(({ source_id, owner_id, t0, t1 }) => source_id === 'ada-full' && owner_id === ada.id && t1 > t0));
  assert.ok(Math.abs(recharges.reduce((sum, { charged_J }) => sum + charged_J, 0) - all.in) < 0.01);
  assert.ok(reads.machineRecharges('bo-buggy').recharges.every(({ source_id, discharged_J }) => source_id === 'bo-reactor' && discharged_J === 0));

  // Accounts: Ada's two banks, in whole joules. Bo has no bank and so no account; FOUNDER has a bank and no account.
  const energy = h.world.bankEnergy('jezero', h.time);
  assert.ok(energy.get(founder.id) > 0);
  const page = reads.balances('jezero');
  assert.equal(page.balances.length, 1);
  assert.equal(page.balances[0].owner.id, ada.id);
  assert.equal(page.balances[0].balance_mJ, Math.round(1000 * energy.get(ada.id)));
  assert.equal(page.total_J, Math.floor(energy.get(ada.id)));
  assert.ok(page.balances[0].balance_J > bank.stats.perf.battery_Wh * 3600, 'more than the capacity of one bank');
  assert.deepEqual(reads.balance(bo.id).balances.map(({ balance_J }) => balance_J), [0, 0]);
  assert.throws(() => reads.balance(founder.id), { message: 'no_account' });
  assert.deepEqual(reads.balances('korolev').balances, []);
});
