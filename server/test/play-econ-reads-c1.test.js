import assert from 'node:assert/strict';
import test from 'node:test';
import { marsTime } from '../../shared/marstime.js';
import { makeEconReads } from '../econ/reads.js';
import { openStore } from '../storage.js';
import { temp } from './world-fixture.js';

const T0 = 1800000000000;
const SOL = marsTime(T0).sol;

function fakeWorld(banks = new Map()) {
  return {
    enabled: true,
    mode: 'open',
    time: () => T0,
    bankEnergy: (site) => new Map(banks.get(site) ?? []),
    energyNow: () => [],
  };
}

test('C1: siteEnergy, machineEnergy, balance and holdings accept owner "me" for signed-in player and refuse anonymous with auth_required', async (t) => {
  const dir = await temp(t, 'adf-play-c1-');
  const store = openStore(dir, 7);
  t.after(() => store.close());
  const econ = store.econ;
  const alice = store.createPlayer('Alice', 'k-alice');
  const bob = store.createPlayer('Bob', 'k-bob');
  store.transaction(() => econ.meter([
    { site: 'jezero', owner_id: alice.id, thing_id: 'rover-1', sol: SOL, kind: 'drive', mJ: 4000, ms: 2000 },
    { site: 'jezero', owner_id: bob.id, thing_id: 'rover-1', sol: SOL, kind: 'drive', mJ: 9000, ms: 3000 },
  ]));
  const world = fakeWorld(new Map([['jezero', [[alice.id, 1000]]]]));
  const market = { view: (r) => r, viewHolding: (id) => ({ id }), viewSocket: (r) => r };
  const reads = makeEconReads({ econ, stage: world, market });

  // siteEnergy with owner "me"
  const siteMe = reads.siteEnergy('jezero', undefined, 'me', alice);
  assert.deepEqual(siteMe, reads.siteEnergy('jezero', undefined, alice.id));
  assert.deepEqual(siteMe.owner, { id: alice.id, name: 'Alice' });
  assert.equal(siteMe.sols[0].used_J, 4);
  assert.throws(
    () => reads.siteEnergy('jezero', undefined, 'me'),
    (err) => err.status === 401 && err.message === 'auth_required' && err.field === 'owner',
  );

  // machineEnergy with owner "me"
  const machineMe = reads.machineEnergy('rover-1', undefined, 'me', alice);
  assert.deepEqual(machineMe, reads.machineEnergy('rover-1', undefined, alice.id));
  assert.deepEqual(machineMe.owner, { id: alice.id, name: 'Alice' });
  assert.equal(machineMe.sols[0].used_J, 4);
  assert.throws(
    () => reads.machineEnergy('rover-1', undefined, 'me'),
    (err) => err.status === 401 && err.message === 'auth_required' && err.field === 'owner',
  );

  // balance with owner "me"
  assert.deepEqual(reads.balance('me', alice), reads.balance(alice.id));
  assert.throws(() => reads.balance('me'), (err) => err.status === 401 && err.message === 'auth_required');

  // market holdings with owner "me"
  const holdingsMe = reads.market('jezero', 'holdings', undefined, alice, 'all', 'me');
  assert.deepEqual(holdingsMe.owner, { id: alice.id, name: 'Alice' });
  assert.throws(
    () => reads.market('jezero', 'holdings', undefined, undefined, 'all', 'me'),
    (err) => err.status === 401 && err.message === 'auth_required' && err.field === 'owner',
  );
});
