import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { SOL_MS } from '../../shared/marstime.js';
import { chargeReading } from '../../shared/sim/state.js';
import { auditEconomy, markEconomy } from '../econ/audit.js';
import { makeEconReads } from '../econ/reads.js';
import { GIFT_LIMIT, MIN_PAY_J } from '../econ/store.js';
import { makeEconWrites } from '../econ/writes.js';
import { BUDGET } from '../world-sched.js';
import { EPOCH, harness, make } from './world-fixture.js';

const site = 'jezero', MJ = MIN_PAY_J;
const code = (status, message) => ({ status, message });

async function colony(t, options = {}) {
  let h;
  h = await harness(t, {
    meter: (...rows) => h.store.econ.meter(...rows),
    owed: (...args) => h.store.econ.owed(...args),
    ...options,
  });
  const a = h.player('Ada'), b = h.player('Bo'), c = h.player('Carmen'), landless = h.player('Dara');
  const plot = h.plot(a, [0, 300]);
  h.plot(b, [180, 300]);
  h.world.land.grant(c, 'korolev', { pos: [0, 0], side_m: 120 });
  const bank = h.design('battery-bank.json'), rover = h.design('starter-buggy.json');
  const econ = h.store.econ;
  const writes = makeEconWrites({ econ, stage: h.world });
  const reads = makeEconReads({ econ, stage: h.world });
  const addBank = (id, owner, J, pos = [0, 0]) => h.add(make(id, owner, bank, { kind: 'placement', pos, battery_Wh: J / 3600 }));
  const addRover = (id, owner, fraction, pos) => h.add(make(id, owner, rover, { pos, battery_Wh: rover.stats.perf.battery_Wh * fraction }));
  const auditOptions = { world: h.world, econ };
  const audit = (more) => [...auditEconomy({ ...auditOptions, ...more })];
  const check = () => {
    const db = new DatabaseSync(h.dir + '/adf.db', { readOnly: true });
    t.after(() => db.close());
    return {
      version: () => db.prepare('PRAGMA data_version').get().data_version,
      planning: () => db.prepare('SELECT * FROM world_site_planning ORDER BY site, owner_id').all(),
    };
  };
  return { h, a, b, c, landless, plot, econ, writes, reads, addBank, addRover, auditOptions, audit, check };
}

test('pay moves whole-joule title at one site and immediately updates a cached balance', async (t) => {
  const { h, a, b, c, landless, econ, reads, writes, addBank, audit, check } = await colony(t);
  const founder = h.founder, commons = h.store.ensurePublic();
  addBank('ada-bank', a, 9 * MJ);
  const { version, planning } = check(), before = version();
  assert.equal(reads.balance(a.id).balances[0].balance_J, 9 * MJ);
  const pay = (caller, to, J = MJ, at = site) => writes.pay(caller, { to: to.id, site: at, J });
  const refusals = [
    [() => pay(a, b, 1.5), 400, 'bad_input'],
    [() => pay(a, b, '1000000'), 400, 'bad_input'],
    [() => pay(a, b, MJ - 1), 400, 'payment_too_small'],
    [() => pay(a, a), 409, 'self_transfer'],
    [() => pay(a, founder), 403, 'reserved_owner'],
    [() => pay(commons, b), 403, 'reserved_owner'],
    [() => pay(founder, b), 403, 'reserved_owner'],
    [() => pay(a, commons), 403, 'reserved_owner'],
    [() => pay(a, landless), 409, 'no_plot'],
    [() => pay(landless, b), 409, 'insufficient_balance'],
    [() => pay(a, c), 409, 'wrong_site'],
    [() => pay(c, b), 409, 'insufficient_balance'],
    [() => pay(a, b, 10 * MJ), 409, 'insufficient_balance'],
    [() => pay(a, b, MJ, 'phobos'), 404, 'bad_site'],
    [() => pay(a, { id: 'missing' }), 404, 'not_found'],
  ];
  for (const [call, status, message] of refusals) assert.throws(call, code(status, message));
  assert.equal(econ.ledgerHead(site), 0);
  assert.deepEqual(planning(), []);
  assert.equal(version(), before);

  const entry = pay(a, b, 6 * MJ);
  assert.deepEqual({ ...entry }, { seq: 1, time: h.time, site, kind: 'pay', from_id: a.id, to_id: b.id, J: 6 * MJ, mJ: 6 * MJ * 1000, ref: null });
  assert.deepEqual(planning().map(({ work }) => work), [BUDGET.command_units]);
  assert.equal(econ.owed(a.id, site), 6 * MJ);
  assert.equal(reads.balance(a.id).balances[0].available_mJ, 3 * MJ * 1000);
  assert.equal(reads.balance(b.id).balances[0].balance_J, 6 * MJ);
  pay(b, a, 2 * MJ);
  assert.equal(econ.owed(a.id, site), 4 * MJ);
  assert.equal(reads.balances(site).total_J, 9 * MJ);
  assert.deepEqual(audit(), []);
  assert.throws(() => reads.balance(commons.id), code(404, 'no_account'));
});

test('payments cannot spend storage already granted to charges, and later charges stop at the title floor', async (t) => {
  const { h, a, b, econ, writes, addBank, addRover, audit } = await colony(t);
  addBank('first-bank', a, 20 * MJ);
  addBank('second-bank', a, 20 * MJ, [100, 0]);
  addRover('first-rover', a, 0.3, [8, 0]);
  addRover('second-rover', a, 0.3, [108, 0]);
  const pairs = [['first-rover', 'first-bank'], ['second-rover', 'second-bank']];
  for (const [rover, source] of pairs) h.world.command(a, rover, { kind: 'charge', source, to_fraction: 0.8 });
  await h.until(() => pairs.every(([id]) => h.world.get(id).thing.current?.kind === 'charge'), 30000, 1000);
  const granted = pairs.reduce((sum, [id]) => {
    const leg = h.world.get(id).thing.current;
    assert.equal(leg?.kind, 'charge');
    return sum + chargeReading(leg, leg.t1).discharged - chargeReading(leg, h.time).discharged;
  }, 0);
  assert.ok(granted > 0);
  const bank_mJ = Math.round(h.world.bankEnergy(site).get(a.id) * 1000);
  const spendable = Math.floor((bank_mJ - granted) / 1000);
  const pay = (J) => writes.pay(a, { to: b.id, site, J });
  assert.ok(spendable >= MJ);
  assert.throws(() => pay(spendable + 1), code(409, 'insufficient_balance'));
  pay(spendable);
  for (let i = 0; i < 12; i++) {
    await h.at(h.time + 10000);
    assert.deepEqual(audit(), [], 'charge crossing the title floor');
  }
  assert.equal(Math.floor(h.world.bankEnergy(site).get(a.id)), econ.owed(a.id, site));
});

test('gifts require the recipient, expire in seven sols, and keep bank title with its owner', async (t) => {
  const { h, a, b, c, landless, plot, econ, reads, addBank, audit, auditOptions, check } = await colony(t);
  const writes = makeEconWrites({ econ, stage: h.world, checkGift: () => assert.fail('obsolete gift hook was called') });
  addBank('ada-bank', a, 6 * MJ + 0.239);
  addBank('bo-bank', b, 8 * MJ + 0.715);
  const mark = markEconomy(auditOptions);
  const give = (thing) => writes.give(a, { thing, to: b.id });
  assert.throws(() => writes.give(a, { thing: 'ada-bank', plot: plot.id, to: b.id }), code(400, 'bad_input'));
  assert.throws(() => writes.give(a, { thing: 'ada-bank', to: landless.id }), code(409, 'no_plot'));
  assert.throws(() => writes.give(a, { thing: 'ada-bank', to: c.id }), code(409, 'wrong_site'));
  assert.throws(() => give('bo-bank'), code(403, 'not_owner'));
  const offer = give('ada-bank');
  assert.equal(offer.expires_at - offer.time, Math.ceil(7 * SOL_MS));
  assert.equal(h.world.get('ada-bank').thing.owner.id, a.id);
  assert.equal(econ.ledgerHead(site), 0);
  assert.throws(() => give('ada-bank'), code(409, 'gift_exists'));
  assert.throws(() => writes.decline(a, offer), code(400, 'bad_input'));
  assert.throws(() => writes.accept(a, { id: offer.id }), code(403, 'not_recipient'));
  assert.deepEqual(writes.decline(b, { id: offer.id }), { id: offer.id, declined: true });
  assert.deepEqual(reads.gifts(site).gifts, []);
  assert.throws(() => writes.accept(b, { id: offer.id }), code(404, 'not_found'));

  const expired = give('ada-bank');
  const { version } = check(), before = version();
  h.time = expired.expires_at - 1;
  assert.deepEqual(reads.gifts(site).gifts, [{ ...expired, from_name: a.name, to_name: b.name }]);
  h.time++;
  assert.deepEqual(reads.gifts(site).gifts, []);
  assert.equal(version(), before, 'listing both sides of expiry leaves the database untouched');
  assert.throws(() => writes.accept(b, { id: expired.id }), code(409, 'gift_expired'));
  const pending = give('ada-bank');
  assert.ok(pending.id > expired.id);

  writes.pay(a, { to: b.id, site, J: MJ });
  assert.throws(() => writes.accept(b, { id: pending.id }), code(409, 'insufficient_balance'));
  assert.equal(h.world.get('ada-bank').thing.owner.id, a.id);
  assert.deepEqual(reads.gifts(site).gifts, [{ ...pending, from_name: a.name, to_name: b.name }]);
  writes.pay(b, { to: a.id, site, J: 2 * MJ });
  const accepted = writes.accept(b, { id: pending.id }).entry;
  assert.equal(accepted.kind, 'give');
  assert.equal(accepted.ref, 'ada-bank');
  assert.equal(accepted.J, 0);
  assert.equal(econ.title(site, a.id), MJ);
  assert.equal(econ.title(site, b.id), -MJ);
  assert.equal(h.world.get('ada-bank').thing.owner.id, b.id);
  assert.equal(h.world.bankEnergy(site).get(b.id), 14 * MJ + 0.954);
  assert.deepEqual(audit({ since: mark }), []);

  const parcelGift = writes.give(a, { plot: plot.id, to: b.id });
  assert.equal(writes.accept(b, { id: parcelGift.id }).entry.ref, plot.id);
  assert.ok(h.world.land.mine(b).parcels.some(({ id }) => id === plot.id));
  const { planning } = check();
  const beforePay = planning();
  assert.equal(writes.pay(a, { to: b.id, site, J: MJ }).J, MJ);
  assert.equal(econ.title(site, a.id), 0);
  assert.deepEqual(planning(), beforePay);
  assert.deepEqual(audit(), []);
});

test('acceptance settles a charging bank and a gifted plot carries its unpromised contents', async (t) => {
  const { h, a, b, plot, econ, writes, reads, addBank, addRover, audit } = await colony(t);
  addBank('ada-bank', a, 80 * MJ);
  addRover('ada-rover', a, 0.3, [8, 0]);
  addRover('parked', a, 0.3, [0, 300]);
  h.world.command(a, 'ada-rover', { kind: 'charge', source: 'ada-bank', to_fraction: 0.8 });
  await h.until(() => h.world.get('ada-rover').thing.current?.kind === 'charge', 30000, 1000);
  assert.equal(h.world.get('ada-rover').thing.current?.kind, 'charge');
  await h.at(h.time + 100);
  const energy = h.world.bankEnergy(site).get(a.id);
  assert.ok(energy < 80 * MJ);
  const offer = writes.give(a, { thing: 'ada-bank', to: b.id });
  writes.accept(b, { id: offer.id });
  assert.equal(h.world.bankEnergy(site).get(b.id), energy);
  assert.equal(h.world.get('ada-rover').thing.current, null);
  assert.ok([...econ.meterRows()].some(({ kind, owner_id, mJ }) => kind === 'discharged' && owner_id === a.id && mJ > 0));
  const parcel = writes.give(a, { plot: plot.id, to: b.id });
  writes.accept(b, { id: parcel.id });
  assert.equal(h.world.get('parked').thing.owner.id, b.id);
  assert.deepEqual(reads.gifts(site).gifts, []);
  assert.equal(econ.ledgerHead(site), 2);
  assert.deepEqual(audit(), []);
});

test('outgoing offers are bounded, and accept and decline use the recipient’s planning pool', async (t) => {
  const { h, a, b, writes, reads, addBank } = await colony(t, { budget: { ...BUDGET, owner_burst_s: 1 } });
  for (let i = 0; i <= GIFT_LIMIT; i++) addBank('bank-' + i, a, MJ, [i * 30, 0]);
  const give = (i) => writes.give(a, { thing: 'bank-' + i, to: b.id });
  const first = give(0);
  let next = 1;
  for (; next < GIFT_LIMIT; next++) {
    await h.at(h.time + 1500);
    give(next);
  }
  await h.at(h.time + 1500);
  assert.throws(() => give(next), code(409, 'gift_limit'));
  assert.equal(reads.gifts(site).gifts.length, GIFT_LIMIT);
  writes.decline(b, { id: first.id });
  give(next);
  const last = reads.gifts(site).gifts[0];
  // Spend what remains of the recipient's burst at this same time.
  writes.accept(b, { id: reads.gifts(site).gifts.at(-1).id });
  assert.throws(() => writes.accept(b, { id: last.id }), code(429, 'throttled'));
});

test('a throw between the world change and the ledger rolls back both sides', async (t) => {
  const { h, a, b, econ, writes, addBank, audit, check } = await colony(t);
  addBank('bank', a, 6 * MJ);
  const offer = writes.give(a, { thing: 'bank', to: b.id });
  const { planning } = check(), before = planning();
  const appendGift = econ.acceptGift, pay = econ.pay;
  econ.acceptGift = () => {
    assert.equal(h.world.get('bank').thing.owner.id, b.id);
    throw new Error('after owner changed');
  };
  assert.throws(() => writes.accept(b, { id: offer.id }), /after owner changed/);
  econ.acceptGift = appendGift;
  assert.equal(h.world.get('bank').thing.owner.id, a.id);
  assert.deepEqual(econ.gift(offer.id), offer);
  assert.equal(econ.ledgerHead(site), 0);
  assert.deepEqual(planning(), before);

  econ.pay = (...args) => {
    pay(...args);
    assert.equal(econ.title(site, a.id), -MJ);
    throw new Error('after payment written');
  };
  assert.throws(() => writes.pay(a, { to: b.id, site, J: MJ }), /after payment written/);
  econ.pay = pay;
  assert.equal(econ.title(site, a.id), 0);
  assert.equal(econ.title(site, b.id), 0);
  assert.equal(econ.ledgerHead(site), 0);
  assert.deepEqual(planning(), before);
  assert.deepEqual(audit(), []);
  writes.accept(b, { id: offer.id });
  assert.equal(h.world.get('bank').thing.owner.id, b.id);
});

test('SIGKILL before commit leaves title, ledger, planning and ownership at the same checkpoint', { timeout: 120000 }, async (t) => {
  const { h, a, b, writes, addBank, check } = await colony(t);
  addBank('bank', a, 6 * MJ);
  const offer = writes.give(a, { thing: 'bank', to: b.id });
  const { planning } = check(), before = planning();
  h.close();
  for (const action of ['acceptGift', 'pay']) {
    const script = `
      import { writeSync } from 'node:fs';
      import { openStore } from './server/storage.js';
      import { makeWorld } from './server/world.js';
      import { makeEconWrites } from './server/econ/writes.js';
      import { flat } from './server/test/world-fixture.js';
      const [dir, from, to, offer, action] = process.argv.slice(1);
      const store = openStore(dir, 7), econ = store.econ;
      const stage = await makeWorld(store, new Map([['jezero', flat], ['korolev', flat]]), {
        now: () => ${EPOCH}, mode: 'open', auto: false, areas: new Map(), meter: econ.meter, owed: econ.owed,
      });
      const writes = makeEconWrites({ econ, stage });
      const append = econ[action];
      econ[action] = (...args) => {
        append(...args);
        writeSync(1, 'both writes staged\\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      };
      if (action === 'acceptGift') writes.accept({ id: to }, { id: Number(offer) });
      else writes.pay({ id: from }, { to, site: 'jezero', J: 1000000 });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, h.dir, a.id, b.id, String(offer.id), action],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.kill('SIGKILL'));
    const exited = once(child, 'exit');
    let errors = '';
    child.stderr.on('data', (data) => { errors += data; });
    const marker = await Promise.race([once(child.stdout, 'data').then(([data]) => String(data)), exited.then(() => errors)]);
    assert.equal(marker, 'both writes staged\n');
    child.kill('SIGKILL');
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    await h.open();
    const econ = h.store.econ;
    assert.deepEqual(planning(), before);
    assert.equal(h.world.get('bank').thing.owner.id, a.id);
    assert.equal(econ.ledgerHead(site), 0);
    assert.deepEqual(econ.titles(site), []);
    assert.deepEqual(econ.gift(offer.id), offer);
    assert.deepEqual([...auditEconomy({ econ, world: h.world })], []);
    h.close();
  }
  await h.open();
  const econ = h.store.econ, resumed = makeEconWrites({ econ, stage: h.world });
  resumed.pay(a, { to: b.id, site, J: MJ });
  // The giver's only bank now holds some of the recipient's title.
  assert.throws(() => resumed.accept(b, { id: offer.id }), code(409, 'insufficient_balance'));
  resumed.pay(b, { to: a.id, site, J: MJ });
  resumed.accept(b, { id: offer.id });
  h.close();
  await h.open();
  assert.equal(h.world.get('bank').thing.owner.id, b.id);
  assert.equal(h.store.econ.gift(offer.id), undefined);
  assert.deepEqual([...h.store.econ.ledger()].map(({ kind }) => kind), ['pay', 'pay', 'give']);
});

test('500 random payments, gifts, charges and discharges keep the real world solvent', async (t) => {
  const { h, a, b, c, econ, writes, addBank, addRover, audit, auditOptions } = await colony(t);
  h.plot(c, [360, 300]);
  const people = [a, b, c];
  for (let i = 0; i < people.length; i++) {
    addBank('bank-' + i, people[i], 120 * MJ, [100 * i, 0]);
    addBank('gift-' + i, people[i], (35 + 3 * i) * MJ + 0.731, [100 * i, -20]);
    addRover('rover-' + i, people[i], 0.5, [100 * i + 8, 0]);
  }
  const mark = markEconomy(auditOptions);
  let seed = 830639;
  const roll = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
  const kinds = ['pay', 'give', 'charge', 'discharge'], done = [0, 0, 0, 0];
  for (let i = 0; i < 500; i++) {
    const owner = roll(people.length), recipient = (owner + 1 + roll(2)) % people.length;
    const from = people[owner], to = people[recipient], operation = roll(kinds.length);
    try {
      if (operation === 0) writes.pay(from, { to: to.id, site, J: (1 + roll(82)) * MJ });
      if (operation === 1) {
        const thing = 'gift-' + roll(people.length);
        const sender = h.world.get(thing).thing.owner;
        const receiver = people.filter(({ id }) => id !== sender.id)[roll(2)];
        const offer = writes.give(sender, { to: receiver.id, thing });
        try { writes.accept(receiver, { id: offer.id }); }
        catch (error) {
          writes.decline(receiver, { id: offer.id });
          throw error;
        }
      }
      if (operation === 2) h.world.command(from, 'rover-' + owner, { kind: 'charge', source: 'bank-' + owner, to_fraction: 0.8 });
      if (operation === 3) h.world.command(from, 'rover-' + owner, { kind: 'discharge', to: 'bank-' + owner, to_fraction: 0.15 });
      done[operation]++;
    } catch (error) {
      assert.equal(error.message, 'insufficient_balance', 'unexpected refusal for ' + kinds[operation]);
    }
    assert.deepEqual(audit({ since: mark }), [], 'after ' + i + ' ' + kinds[operation]);
    await h.at(h.time + 2500 + roll(16000));
    for (const player of people) {
      const bank_J = Math.floor(h.world.bankEnergy(site).get(player.id) ?? 0);
      assert.ok(bank_J + econ.title(site, player.id) >= 0);
    }
    assert.deepEqual(audit({ since: mark }), [], 'after the world stepped for action ' + i + ' ' + kinds[operation]);
  }
  for (const kind of ['charge_in', 'discharge', 'deposit']) {
    assert.ok([...econ.meterRows()].some((row) => row.kind === kind && row.mJ > 0), kind + ' really moved energy');
  }
  for (let i = 0; i < done.length; i++) assert.ok(done[i] > 30, 'fewer than 30 successful ' + kinds[i] + ' actions');
  t.diagnostic(kinds.map((kind, i) => kind + ' ' + done[i]).join(', '));
});
