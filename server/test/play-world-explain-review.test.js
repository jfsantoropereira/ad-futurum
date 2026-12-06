// Review fixes to the world-bugs commits (C3a, C4, N1): R1 to R7.
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeDesign } from '../input.js';
import { harness, make, stockThing } from './world-fixture.js';

// An owned fabricator (a bin that also builds), its bank and loaded haulers. Hauler ids
// sort before and after 'fab', so givers run both before and after the bin in a turn.
function yard(h, { ids = ['a-hauler', 'z-hauler'], fabSoil = 1 } = {}) {
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  const design = makeDesign({ name: 'Block', kind: 'structure', parts: [{ type: 'box', material: 'concrete', size: [0.15, 0.15, 0.15] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, design, true));
  const fab = stockThing(make('fab', owner, h.design('fabricator.json'), { kind: 'placement', time: h.time, battery_Wh: 0 }), design, { multiplier: 10, mJ: 500000 });
  fab.state.soil = [0, fabSoil];
  fab.soil_mJ = 500000;
  const haulers = ids.map((id, i) => {
    const hauler = make(id, owner, h.design('hauler.json'), { pos: [40, i * 12 - 6], time: h.time });
    hauler.state.soil = [0, 1];
    return hauler;
  });
  h.add(fab, ...haulers, make('bank', owner, h.design('battery-bank.json'), { kind: 'placement', pos: [-30, 0], time: h.time, battery_Wh: 5000 }));
  return { owner, design, build: () => h.world.command(owner, 'fab', { kind: 'build', design_id: design.id }),
    give: (id) => h.world.command(owner, id, { kind: 'transfer', to: 'fab', seconds: 3600 }) };
}

test('R1: a giver waiting at a building fabricator is not woken each round and never cuts into the build', async (t) => {
  const h = await harness(t);
  const { build, give } = yard(h, { ids: ['a-hauler'] });
  build();
  await h.at(h.time + 12000);
  give('a-hauler');
  const seqs = new Set();
  let cut = null;
  await h.until(() => {
    const fab = h.world.get('fab'), { thing, state } = h.world.get('a-hauler');
    if (thing.status === 'waiting') seqs.add(thing.plan_seq);
    if (fab.thing.build && state.activity === 'transfer') cut ??= `unloads into fab at ${h.time} mid-build`;
    return fab.thing.status === 'stopped';
  }, 900000, 1000);
  assert.equal(cut, null);
  assert.equal(h.status('fab'), 'stopped/done');
  assert.ok(seqs.size <= 2, `replanned ${seqs.size} times while it waited`);
  await h.until(() => h.world.get('a-hauler').thing.status === 'stopped', 300000, 1000);
  assert.equal(h.status('a-hauler'), 'stopped/done');
});

test('R2: a second giver waiting at a bin is woken when the first one\'s unload ends', async (t) => {
  for (const ids of [['a-hauler', 'b-hauler'], ['y-hauler', 'z-hauler']]) {
    await t.test(ids.join(' and '), async (t) => {
      const h = await harness(t);
      const { build, give } = yard(h, { ids });
      build();
      await h.at(h.time + 12000);
      for (const id of ids) give(id);
      const done = () => ids.every((id) => h.world.get(id).thing.status === 'stopped');
      await h.until(() => h.world.get('fab').thing.status === 'stopped' && done(), 900000, 1000);
      for (const id of ids) assert.equal(h.status(id), 'stopped/done', id);
      assert.equal(h.status('fab'), 'stopped/done');
    });
  }
});

// A plan worked out at one time and published later: a read in between moved the
// world's clock on (observedThrough), as a reader does while planning is sliced.
async function latePublish(t, late_ms, from = 3000) {
  const { BUDGET } = await import('../world-sched.js');
  const h = await harness(t, { budget: { ...BUDGET, quantum: 1, turn_units: 1 } });
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  const buggy = h.design('starter-buggy.json');
  h.add(make('bank', owner, h.design('battery-bank.json'), { kind: 'placement', pos: [0, 0], battery_Wh: 5000 }),
    make('rover', owner, buggy, { pos: [8, 0], battery_Wh: buggy.stats.perf.battery_Wh / 4 }));
  h.time += from;
  h.world.command(owner, 'rover', { kind: 'charge', source: 'bank', to_fraction: 0.6 });
  const start = h.time;
  h.world.runTurn();
  h.time = start + late_ms;
  h.world.get('rover');
  await h.at(h.time);
  return { h, start };
}

test('R3: a charging wait published after its round began is worked out again, not slept past the next round', async (t) => {
  // Queued at 3 s past a round for the round 7 s later, published 12 s late: the next round is 17 s on.
  const { h, start } = await latePublish(t, 12000);
  await h.at(start + 18000);
  assert.equal(h.status('rover'), 'running/', 'charging from the first round after the late publish');
});

test('R3: a charging wait published late but before its round still wakes at the round', async (t) => {
  const { h, start } = await latePublish(t, 4000);
  await h.at(start + 7500);
  assert.equal(h.status('rover'), 'running/', 'charging from the round it queued for');
});

test('R4: after a restart a queued charger and a queued fabricator take the first round, not the shifted one', async (t) => {
  const h = await harness(t);
  const { build } = yard(h, { ids: [] });
  const owner = h.store.player(h.world.get('fab').thing.owner.id);
  const buggy = h.design('starter-buggy.json');
  h.add(make('rover', owner, buggy, { pos: [-30, 6], battery_Wh: buggy.stats.perf.battery_Wh / 4, time: h.time }));
  await h.at(h.time + 3000);
  h.world.command(owner, 'rover', { kind: 'charge', source: 'bank', to_fraction: 0.6 });
  build();
  await h.at(h.time + 1000);
  assert.equal(h.status('rover'), 'waiting/charger_queue');
  assert.equal(h.status('fab'), 'waiting/build_queue');
  h.close();
  // Back after a week and a few seconds, 2.5 s before a round: the shifted waits fall mid-round.
  const reopen = h.time + 7 * 86400000 + 3456;
  assert.equal(reopen % 10000, 7456);
  await h.open(reopen);
  await h.at();
  const reasons = new Set();
  for (let at = reopen; at <= reopen + 3500; at += 250) {
    await h.at(at);
    reasons.add(h.status('fab'));
  }
  assert.equal(h.status('rover'), 'running/', 'the rover charges in the first round after the restart');
  assert.ok(h.world.get('fab').thing.build.used_mJ > 0, 'the build draws in the first round after the restart');
  assert.ok(![...reasons].some((r) => r.endsWith('charger_empty')), [...reasons].join(', '));
});

test('R4: a fabricator queued behind a charge that ends early joins the next round, not charger_empty', async (t) => {
  const h = await harness(t);
  const { build } = yard(h, { ids: [] });
  const owner = h.store.player(h.world.get('fab').thing.owner.id);
  const buggy = h.design('starter-buggy.json'), cap = buggy.stats.perf.battery_Wh;
  h.add(make('rover', owner, buggy, { pos: [-30, 6], battery_Wh: cap * 0.25, time: h.time }));
  await h.at(h.time + 3000);
  // Charged a little: its leg in the first round ends a few seconds in.
  h.world.command(owner, 'rover', { kind: 'charge', source: 'bank', to_fraction: 0.255 });
  const round = Math.ceil(h.time / 10000) * 10000;
  await h.at(round + 500);
  assert.equal(h.status('rover'), 'running/');
  build();
  const reasons = new Set();
  for (let at = round + 500; at <= round + 11000; at += 250) {
    await h.at(at);
    reasons.add(h.status('fab'));
  }
  assert.ok(![...reasons].some((r) => r.endsWith('charger_empty')), [...reasons].join(', '));
  assert.ok(h.world.get('fab').thing.build.used_mJ > 0, 'the build draws from the next round on: ' + [...reasons].join(', '));
});

// A fabricator and its bank in two corners of the plot, out of the way of a product in the middle.
function corners(h, { box = 0.1, bank_Wh = 5000 } = {}) {
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  const sample = makeDesign({ name: 'Sample', kind: 'structure', parts: [{ type: 'box', material: 'concrete', size: [box, box, box] }] });
  const fab = stockThing(make('fab', owner, h.design('fabricator.json'), { kind: 'placement', pos: [56, 56], time: h.time, battery_Wh: 0 }), sample, { multiplier: 6 });
  fab.state.soil = [0, 1];
  fab.soil_mJ = 500000;
  h.add(fab, make('bank', owner, h.design('battery-bank.json'), { kind: 'placement', pos: [56, -56], time: h.time, battery_Wh: bank_Wh }));
  const design = (name, parts) => {
    const made = makeDesign({ name, kind: 'structure', parts });
    h.store.transaction(() => h.store.putDesign(owner.id, made, true));
    return made;
  };
  const part = (x) => ({ type: 'box', material: 'concrete', size: [box, box, box], pos: [x, 0, 0] });
  return { owner, design, part, products: () => h.world.near('jezero', [0, 0], 128).things.filter(({ thing }) => thing.id.startsWith('built-')) };
}

test('R5: a build waiting for room before it starts goes ahead once the room opens', async (t) => {
  const h = await harness(t);
  const { owner, design, part, products } = corners(h);
  // About 108 m across: it fits only near the middle of the 120 m plot, where a rover is parked.
  const wide = design('Wide', [part(-53), part(53)]);
  const buggy = h.design('starter-buggy.json');
  h.add(make('rover', owner, buggy, { pos: [0, -20], time: h.time }));
  h.world.command(owner, 'fab', { kind: 'build', design_id: wide.id });
  await h.until(() => h.world.get('fab').thing.reason === 'no_room', 60000, 500);
  assert.equal(h.status('fab'), 'waiting/no_room');
  assert.equal(h.world.get('fab').thing.build, undefined, 'nothing spent');
  h.world.command(owner, 'rover', { kind: 'go_to', pos: [100, -20] });
  await h.until(() => products().length > 0, 900000, 1000);
  assert.equal(products().length, 1, h.status('fab'));
  assert.equal(h.status('fab'), 'stopped/done');
});

test('R5: ground that fills up during a build leaves it waiting for room when done, and it can be cancelled', async (t) => {
  const h = await harness(t);
  const { owner, design, part, products } = corners(h, { box: 0.15 });
  const block = design('Block', [part(0)]);
  h.world.command(owner, 'fab', { kind: 'build', design_id: block.id });
  await h.until(() => h.world.get('fab').thing.build?.used_mJ > 0, 120000, 500);
  const { total_mJ, used_mJ } = h.world.get('fab').thing.build;
  assert.ok(used_mJ < total_mJ, 'still building');
  // A placement wider than the plot, corners and all, lands meanwhile.
  h.add(make('wall', owner, design('Wall', [part(-90), part(90)]), { kind: 'placement', time: h.time }));
  await h.until(() => h.world.get('fab').thing.reason === 'no_room', 900000, 1000);
  const waiting = h.world.get('fab');
  assert.equal(waiting.thing.status, 'waiting');
  assert.equal(waiting.thing.build.used_mJ, waiting.thing.build.total_mJ, 'all spent, nowhere to put it');
  assert.deepEqual(products(), []);
  h.world.stop(owner, 'fab');
  assert.equal(h.world.get('fab').thing.build, undefined);
  assert.equal(h.status('fab'), 'stopped/cancelled');
});

// A seller's hauler with a paid load for the buyer's busy fabricator. `offer(time)` is the order as the market quotes it.
async function paidDelivery(t, offer) {
  const h = await harness(t, { delivery: (_seller, bin, time) => bin.id === 'fab' ? offer(time) : null });
  const { owner } = yard(h, { ids: [] });
  // Big enough to keep the fabricator busy for the whole test.
  const big = makeDesign({ name: 'Big block', kind: 'structure', parts: [{ type: 'box', material: 'concrete', size: [0.3, 0.3, 0.3] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, big, true));
  const build = () => h.world.command(owner, 'fab', { kind: 'build', design_id: big.id });
  const seller = h.player('Seller');
  h.plot(seller, [130, 0]);
  const hauler = make('a-seller-hauler', seller, h.design('hauler.json'), { pos: [75, 0], time: h.time });
  hauler.state.soil = [0, 1];
  h.add(hauler);
  build();
  await h.at(h.time + 12000);
  h.world.command(seller, 'a-seller-hauler', { kind: 'transfer', to: 'fab', seconds: 3600 });
  await h.until(() => h.status('a-seller-hauler') === 'waiting/receiver_busy', 120000, 1000);
  assert.equal(h.status('a-seller-hauler'), 'waiting/receiver_busy');
  return h;
}
const order = (expires) => ({ m3: 1, tag: { kind: 'delivery', id: 1, soil: 'any', m3: 1 }, ...(expires && { expires }) });

test('R6: a paid delivery waiting at a busy bin gives up when its order expires', async (t) => {
  let expires = Infinity;
  const h = await paidDelivery(t, (time) => time < expires ? order(expires) : null);
  // The order runs out a minute from now; the transfer's own wait is an hour.
  expires = h.time + 60000;
  h.world.command(h.store.player(h.world.get('a-seller-hauler').thing.owner.id), 'a-seller-hauler', { kind: 'transfer', to: 'fab', seconds: 3600 });
  await h.until(() => h.world.get('a-seller-hauler').thing.status === 'stopped', 120000, 1000);
  assert.equal(h.status('a-seller-hauler'), 'stopped/no_receiver');
  assert.ok(h.time <= expires + 2000, `stopped at ${h.time - expires} ms after expiry`);
});

test('R6: a paid delivery waiting at a busy bin is woken when its order closes', async (t) => {
  let open = true;
  const h = await paidDelivery(t, () => open ? order() : null);
  open = false;
  h.world.atomic(() => h.world.closeSoilOrder('jezero', 'fab', 1, h.time));
  await h.at(h.time + 2000);
  assert.equal(h.status('a-seller-hauler'), 'stopped/no_receiver');
});

test('R7: a build that first waited for power checks for room again before it spends anything', async (t) => {
  const h = await harness(t);
  // The corner bank is empty: the build waits for power before it starts.
  const { owner, design, part } = corners(h, { box: 0.15, bank_Wh: 0 });
  const block = design('Block', [part(0)]);
  const store = h.design('battery-bank.json');
  h.world.command(owner, 'fab', { kind: 'build', design_id: block.id });
  await h.at(h.time + 30000);
  const before = h.world.get('fab').thing;
  assert.equal(before.status + '/' + before.reason, 'waiting/charger_empty');
  // The plot fills, then power comes.
  h.add(make('wall', owner, design('Wall', [part(-90), part(90)]), { kind: 'placement', time: h.time }),
    make('full-bank', owner, store, { kind: 'placement', pos: [-56, -56], time: h.time }));
  await h.until(() => h.world.get('fab').thing.reason === 'no_room', 120000, 1000);
  const fab = h.world.get('fab').thing;
  assert.equal(fab.reason, 'no_room');
  assert.ok(!(fab.build?.used_mJ > 0), 'nothing spent: ' + JSON.stringify(fab.build));
  assert.equal(fab.soil_mJ, 500000);
});

test('R4 review: a resume after a boot that recorded the pause and stopped waits for a round after it, not one already gone', async (t) => {
  const h = await harness(t);
  const { owner } = yard(h, { ids: [] });
  const buggy = h.design('starter-buggy.json');
  h.add(make('rover', h.store.player(owner.id), buggy, { pos: [-30, 6], battery_Wh: buggy.stats.perf.battery_Wh / 4, time: h.time }));
  await h.at(h.time + 3000);
  h.world.command(owner, 'rover', { kind: 'charge', source: 'bank', to_fraction: 0.6 });
  await h.at(h.time + 1000);
  assert.equal(h.status('rover'), 'waiting/charger_queue');
  h.close();
  // The first boot records the outage and stops before any job runs.
  const first = h.time + 7 * 86400000 + 3456;
  await h.open(first);
  h.close();
  // The second comes 12 s later, past the round the first one would have queued for.
  const second = first + 12000;
  await h.open(second);
  const round = Math.ceil(second / 10000) * 10000;
  await h.at(second + 100);
  assert.equal(h.status('rover'), 'waiting/charger_queue', 'it waits for the next round');
  assert.equal(h.world.get('rover').thing.waiting.until, round);
  await h.at(round + 500);
  assert.equal(h.status('rover'), 'running/');
});

test('R3 review: a charging wait published past its round queues for the next round start', async (t) => {
  for (const from of [3000, 4000, 5000]) {
    await t.test('queued ' + from + ' ms into a round', async (t) => {
      const { h, start } = await latePublish(t, 12000, from);
      const next = Math.ceil((start + 12000) / 10000) * 10000;
      await h.at(next - 500);
      assert.equal(h.status('rover'), 'waiting/charger_queue', 'it waits for the round boundary');
      assert.equal(h.world.get('rover').thing.waiting.until, next);
      await h.at(next + 500);
      assert.equal(h.status('rover'), 'running/');
    });
  }
});

test('R1/R2/R6 review: a giver waiting at a bin across a restart is still woken when the bin frees', async (t) => {
  const h = await harness(t);
  const { build, give } = yard(h, { ids: ['a-hauler'] });
  build();
  await h.at(h.time + 12000);
  give('a-hauler');
  await h.until(() => h.status('a-hauler') === 'waiting/receiver_busy', 120000, 1000);
  h.close();
  await h.open(h.time + 120000);
  await h.until(() => h.world.get('fab').thing.status === 'stopped', 900000, 1000);
  const done = h.time;
  assert.equal(h.status('fab'), 'stopped/done');
  await h.until(() => h.world.get('a-hauler').thing.status === 'stopped', 600000, 1000);
  assert.equal(h.status('a-hauler'), 'stopped/done');
  assert.ok(h.time - done < 30000, `woken ${h.time - done} ms after the build ended`);
});

test('R6 review: a paid load whose order closed while it waited takes its no_receiver fallback', async (t) => {
  let open = true;
  const h = await paidDelivery(t, () => open ? order() : null);
  const seller = h.store.player(h.world.get('a-seller-hauler').thing.owner.id);
  h.world.program(seller, 'a-seller-hauler', [{ kind: 'transfer', to: 'fab', seconds: 3600,
    on: { no_receiver: [{ kind: 'go_to', pos: [140, 0] }] } }]);
  await h.until(() => h.status('a-seller-hauler') === 'waiting/receiver_busy', 120000, 1000);
  open = false;
  h.world.atomic(() => h.world.closeSoilOrder('jezero', 'fab', 1, h.time));
  await h.until(() => h.world.get('a-seller-hauler').thing.status === 'stopped', 300000, 1000);
  assert.equal(h.status('a-seller-hauler'), 'stopped/done');
  assert.ok(Math.hypot(h.world.get('a-seller-hauler').state.pos[0] - 140, h.world.get('a-seller-hauler').state.pos[1]) < 1, 'it drove home');
});

test('R3 review 3: a publish landing exactly on a round start queues for the next round, with no empty wait', async (t) => {
  // From 3 s into a round the queued round is 7 s on: published 7 s late lands on it, 17 s late on the one after.
  for (const late of [7000, 17000]) {
    await t.test(late + ' ms late', async (t) => {
      const { h, start } = await latePublish(t, late, 3000);
      const write = start + late;
      assert.equal(write % 10000, 0);
      assert.equal(h.status('rover'), 'waiting/charger_queue');
      assert.equal(h.world.get('rover').thing.waiting.until, write + 10000);
    });
  }
});

test("R1/R2/R6 review 3: a giver's wait at a bin keeps the time it had left across a restart", async (t) => {
  const h = await harness(t);
  const { build, owner } = yard(h, { ids: ['a-hauler'] });
  build();
  await h.at(h.time + 12000);
  h.world.command(owner, 'a-hauler', { kind: 'transfer', to: 'fab', seconds: 120 });
  await h.until(() => h.status('a-hauler') === 'waiting/receiver_busy', 120000, 1000);
  const waited = h.time - h.world.get('a-hauler').thing.waiting.since;
  assert.ok(waited < 100000, String(waited));
  h.close();
  // Down for five minutes, longer than the wait had left.
  await h.open(h.time + 300000);
  await h.at(h.time + 1000);
  assert.equal(h.status('a-hauler'), 'waiting/receiver_busy', 'still waiting out the time it had left');
});
test('R4 review 3: a fabricator waking mid-leg of a round it was not counted in queues, not charger_empty', async (t) => {
  const h = await harness(t);
  const { owner, design, part } = corners(h, { box: 0.3 });
  const block = design('Block', [part(0)]);
  h.time += 3000;
  h.world.command(owner, 'fab', { kind: 'build', design_id: block.id });
  // The first fabricator queues for the round at 10 s, and at 20 s its roster has stood a
  // round, so its next leg runs two rounds, to 40 s. A second one backs off to 30 s,
  // as from an empty charger, and wakes inside that leg, whose round left it out.
  const start = h.time - 3000;
  const second = stockThing(make('fab2', owner, h.design('fabricator.json'), { kind: 'placement', pos: [56, 30], time: h.time, battery_Wh: 0 }), block, { multiplier: 2 });
  second.state.soil = [0, 1];
  second.soil_mJ = 500000;
  second.program = [{ kind: 'build', design_id: block.id }];
  second.wait = { reason: 'charger_empty', source: 'bank', until: start + 30000, since: h.time, count: 2 };
  second.due = start + 30000;
  h.add(second);
  const reasons = [];
  for (let at = h.time; at <= start + 45000; at += 500) {
    await h.at(at);
    const status = h.status('fab') + ' ' + h.status('fab2');
    if (reasons.at(-1)?.[1] !== status) reasons.push([at - start, status]);
  }
  const woken = reasons.filter(([at]) => at > 30000).map(([, status]) => status.split(' ')[1]);
  assert.ok(!woken.includes('waiting/charger_empty'), JSON.stringify(reasons));
  assert.ok(h.world.get('fab2').thing.build?.used_mJ > 0, 'it draws from the first round it is counted in: ' + JSON.stringify(reasons));
});

test('Round 4, 2: no_receiver and no_exit say why', async (t) => {
  const h = await harness(t);
  const { owner, build } = yard(h, { ids: ['a-hauler', 'b-hauler'] });
  const other = h.player('Other');
  h.plot(other, [300, 0]);
  const fab = h.design('fabricator.json');
  h.add(make('their-bin', other, fab, { kind: 'placement', pos: [300, 0] }),
    make('far-digger', owner, h.design('starter-digger.json'), { pos: [-55, 55] }));
  build();
  await h.at(h.time + 12000);
  // Another owner's bin with no order; an own busy bin past the seconds; a machine that never loads, far off.
  h.world.command(owner, 'a-hauler', { kind: 'transfer', to: 'their-bin', seconds: 600 });
  h.world.command(owner, 'b-hauler', { kind: 'transfer', to: 'fab', seconds: 20 });
  h.world.command(owner, 'far-digger', { kind: 'dig', escape: [0, 0] });
  await h.until(() => ['a-hauler', 'b-hauler', 'far-digger'].every((id) => h.world.get(id).thing.status === 'stopped'), 300000, 1000);
  const foreign = h.world.get('a-hauler').thing;
  assert.equal(foreign.reason, 'no_receiver');
  assert.match(foreign.detail.why, /open delivery order/);
  const late = h.world.get('b-hauler').thing;
  assert.equal(late.reason, 'no_receiver');
  assert.equal(late.detail.seconds, 20);
  assert.ok(late.detail.elapsed_s >= 20);
  assert.ok(['receiver_busy', 'receiver'].includes(late.detail.waiting_for) || late.detail.still_to_drive_m > 0, JSON.stringify(late.detail));
  const stuck = h.world.get('far-digger').thing;
  assert.equal(stuck.reason, 'no_exit');
  assert.equal(stuck.detail.dig_span_m, 20);
  assert.ok(stuck.detail.distance_m > 20);
});

test('Round 4, 3: charging at an own generator when the owner has banks says where its output goes', async (t) => {
  const h = await harness(t);
  const owner = h.player('Cedar');
  h.plot(owner, [0, 0]);
  const reactor = makeDesign({ name: 'Relay', kind: 'structure', parts: [{ type: 'reactor', power_w: 2500 }] });
  h.store.transaction(() => h.store.putDesign(owner.id, reactor, true));
  const buggy = h.design('starter-buggy.json');
  h.add(make('relay', owner, reactor, { kind: 'placement', pos: [0, 0] }),
    make('cedar-bank', owner, h.design('battery-bank.json'), { kind: 'placement', pos: [-50, -50], battery_Wh: 5000 }),
    make('courier', owner, buggy, { pos: [55, 0], battery_Wh: buggy.stats.perf.battery_Wh / 4 }));
  h.world.command(owner, 'courier', { kind: 'charge', source: 'relay', to_fraction: 0.6 });
  await h.until(() => h.status('courier') === 'waiting/charger_empty', 300000, 1000);
  const { waiting } = h.world.get('courier').thing;
  assert.match(waiting.detail.why, /goes into its owner's banks/);
  assert.deepEqual(waiting.detail.banks, ['cedar-bank']);
  assert.equal(waiting.detail.generator_W, 2500);
});

test('Round 4, 4: a build of a machine that will start uncharged and out of reach of a charger is warned, not refused', async (t) => {
  const h = await harness(t);
  const { owner, design, part } = corners(h);
  const rover = h.design('starter-buggy.json', (d) => {
    d.name = 'Workshop rover';
    for (const p of d.parts) {
      for (const field of ['pos', 'size']) if (p[field]) p[field] = p[field].map((n) => n * 0.3);
      for (const field of ['radius', 'width', 'height', 'shell']) if (p[field]) p[field] *= 0.3;
    }
  });
  const block = design('Block', [part(0)]);
  // Earth-only components on the starter buggy are refused without an explicit fallback.
  assert.throws(() => h.world.command(owner, 'fab', { kind: 'build', design_id: rover.id }),
    (err) => err.status === 409 && err.message === 'earth_only_component');
  // The bank is in the plot's far corner, 112 m from the fabricator.
  const step = { kind: 'build', design_id: rover.id, on: { earth_only_component: [{ kind: 'wait', seconds: 1 }] } };
  const reply = h.world.program(owner, 'fab', [step]);
  assert.equal(reply.warnings?.length, 1, JSON.stringify(reply.warnings));
  const [warning] = reply.warnings;
  assert.equal(warning.code, 'start_uncharged');
  assert.equal(warning.nearest_source, 'bank');
  assert.ok(warning.nearest_source_m > warning.reach_m, JSON.stringify(warning));
  assert.equal(warning.product_pos.length, 2);
  // A structure, and a machine with a charger in reach, need no warning.
  h.world.stop(owner, 'fab');
  assert.equal(h.world.command(owner, 'fab', { kind: 'build', design_id: block.id }).warnings, undefined);
  h.world.stop(owner, 'fab');
  // A bank five metres from where the first build would have put the machine.
  const [x, z] = warning.product_pos;
  h.add(make('near-bank', owner, h.design('battery-bank.json'), { kind: 'placement', pos: [x - 5, z], time: h.time }));
  assert.equal(h.world.program(owner, 'fab', [step]).warnings, undefined);
});

test('Round 4, 4: an empty machine\'s no_charge says how far the nearest charger is and how near it must be', async (t) => {
  const h = await harness(t);
  const { owner } = corners(h);
  const buggy = h.design('starter-buggy.json');
  h.add(make('empty', owner, buggy, { pos: [0, 0], battery_Wh: 0, time: h.time }));
  h.world.command(owner, 'empty', { kind: 'charge', source: 'bank' });
  await h.until(() => h.world.get('empty').thing.status === 'stopped', 60000, 1000);
  const { thing } = h.world.get('empty');
  assert.equal(thing.reason, 'no_charge');
  assert.equal(thing.detail.nearest_source, 'bank');
  assert.ok(thing.detail.nearest_source_m > thing.detail.reach_m, JSON.stringify(thing.detail));
});

test('Round 4, 1: a no_path from a machine that cannot leave where it stands says so and names the escape dig', async (t) => {
  const { closedCut } = await import('./world-fixture.js');
  const h = await harness(t, { provider: closedCut });
  const owner = h.player('Ann');
  h.plot(owner, [0, 0]);
  h.add(make('digger', owner, h.design('excavator.json')), make('rover', owner, h.design('starter-buggy.json'), { pos: [30, 30] }));
  h.world.command(owner, 'digger', { kind: 'go_to', pos: [14, 0] });
  h.world.command(owner, 'rover', { kind: 'go_to', pos: [45, 30] });
  await h.until(() => ['digger', 'rover'].every((id) => h.world.get(id).thing.status === 'stopped'), 60000, 1000);
  const { thing } = h.world.get('digger');
  assert.equal(thing.reason, 'no_path');
  assert.equal(thing.detail.stuck_where_it_stands, true);
  assert.match(thing.detail.hint, /escape/);
  assert.equal(h.status('rover'), 'stopped/done');
});

test('Round 4, 1: an approach that stops lists the sides of the bank, the ship\'s keep-out over those beside it', async (t) => {
  const { closedCut } = await import('./world-fixture.js');
  const h = await harness(t, { provider: closedCut });
  const owner = h.player('Aspen');
  h.plot(owner, [40, 0]);
  const box = { type: 'box', material: 'steel', size: [0.2, 0.2, 0.2] };
  const ship = makeDesign({ name: 'Ship', kind: 'structure', parts: [{ ...box, pos: [-12.7, 0, 0] }, { ...box, pos: [12.7, 0, 0] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, ship, true));
  const bank = h.design('battery-bank.json');
  // As on ASPEN's third plot: the ship 15 m from a row of banks. The digger is down in a pit.
  h.add(make('ship', owner, ship, { kind: 'placement', pos: [49, 0] }),
    ...[-24, -12, 12, 24].map((z) => make('vault' + (z + 24), owner, bank, { kind: 'placement', pos: [40, z], battery_Wh: 0 })),
    make('digger', owner, h.design('excavator.json'), { pos: [0, 0] }));
  h.world.command(owner, 'digger', { kind: 'discharge', to: 'vault36', to_fraction: 0.3 });
  await h.until(() => h.world.get('digger').thing.status === 'stopped', 120000, 1000);
  const { thing } = h.world.get('digger');
  assert.equal(thing.reason, 'no_path');
  const sides = thing.detail.sides;
  assert.equal(sides.length, 16);
  const byShip = sides.filter((side) => side.blocked_by === 'keep_out' && side.blocker === 'ship');
  assert.ok(byShip.length > 0 && byShip.every((side) => side.keep_out_m > 12.6), JSON.stringify(sides));
  assert.ok(sides.some((side) => side.blocked_by === 'clear'), JSON.stringify(sides));
});

test('Review 4.3: the uncharged-start warning looks at a few spots and designs only', async (t) => {
  const h = await harness(t);
  const { owner } = corners(h);
  const scaled = (name, k) => h.design('starter-buggy.json', (d) => {
    d.name = name;
    for (const p of d.parts) {
      for (const field of ['pos', 'size']) if (p[field]) p[field] = p[field].map((n) => n * k);
      for (const field of ['radius', 'width', 'height', 'shell']) if (p[field]) p[field] *= k;
    }
  });
  const rovers = Array.from({ length: 6 }, (_, i) => scaled('Rover ' + i, 0.3 + i * 0.01));
  const fallback = { earth_only_component: [{ kind: 'wait', seconds: 1 }] };
  // Six distinct machines in one program: a warning for the first few only.
  const reply = h.world.program(owner, 'fab', rovers.map(({ id }) => ({ kind: 'build', design_id: id, on: fallback })));
  assert.ok(reply.warnings.length > 0 && reply.warnings.length <= 3, String(reply.warnings?.length));
  h.world.stop(owner, 'fab');
  // A placement round the fabricator pushes the nearest free spot beyond the spots looked at: no warning.
  const box = { type: 'box', material: 'concrete', size: [0.2, 0.2, 0.2] };
  const ring = makeDesign({ name: 'Ring', kind: 'structure', parts: [{ ...box, pos: [-10, 0, 0] }, { ...box, pos: [10, 0, 0] }] });
  h.store.transaction(() => h.store.putDesign(owner.id, ring, true));
  h.add(make('ring', owner, ring, { kind: 'placement', pos: [56, 56], time: h.time }));
  assert.equal(h.world.program(owner, 'fab', [{ kind: 'build', design_id: rovers[0].id, on: fallback }]).warnings, undefined);
});

test('Round 6, 1: dig_blocked and dump_full say which lanes and sides were given up for want of a way there', async (t) => {
  const { closedCut } = await import('./world-fixture.js');
  const h = await harness(t, { provider: closedCut });
  const owner = h.player('Larch');
  h.plot(owner, [0, 0]);
  const excavator = h.design('excavator.json');
  // Both down in a pit they cannot drive out of; the dig and the tip are out on the flat.
  const tipper = make('tipper', owner, excavator, { pos: [0, 1] });
  tipper.state.soil = [0, 0.3];
  h.add(make('digger', owner, excavator, { pos: [0, -1] }), tipper);
  h.world.command(owner, 'digger', { kind: 'dig', from: [20, 20], to: [26, 26], depth_m: 0.2 });
  h.world.command(owner, 'tipper', { kind: 'dump', pos: [-25, 25] });
  await h.until(() => ['digger', 'tipper'].every((id) => h.world.get(id).thing.status === 'stopped'), 600000, 2000);
  const dig = h.world.get('digger').thing;
  assert.equal(dig.reason, 'dig_blocked');
  assert.equal(dig.detail.lanes_shut, dig.detail.lanes);
  assert.equal(dig.detail.lanes_shut_no_way_there, dig.detail.lanes, JSON.stringify(dig.detail));
  assert.equal(dig.detail.approach.point.length, 2);
  assert.ok(['no_path', 'no_entry'].includes(dig.detail.approach.stop), JSON.stringify(dig.detail.approach));
  const dump = h.world.get('tipper').thing;
  assert.equal(dump.reason, 'dump_full');
  assert.ok(dump.detail.sides_shut_no_way_there > 0, JSON.stringify(dump.detail));
  assert.equal(dump.detail.approach.point.length, 2);
});

test('Round 6, 2: a paid load against a filled order, or one with less left than the load, says so and what is left', async (t) => {
  let left = 2;
  const offer = () => left > 0 ? { m3: left, tag: { kind: 'delivery', id: 7, soil: 'any', m3: left } } : null;
  const h = await harness(t, { delivery: (_seller, bin) => bin.id === 'their-bin' ? offer() : null });
  const owner = h.player('Rowan'), buyer = h.player('Larch');
  h.plot(owner, [0, 0]);
  h.plot(buyer, [200, 0]);
  h.add(make('their-bin', buyer, h.design('fabricator.json'), { kind: 'placement', pos: [150, 0] }));
  const mole = (id) => { const m = make(id, owner, h.design('hauler.json'), { pos: [40, 0], time: h.time }); m.state.soil = [0, 1]; return m; };
  h.add(mole('short'), mole('filled'));
  left = 0.5;
  h.world.command(owner, 'short', { kind: 'transfer', to: 'their-bin', seconds: 600, order: 7 });
  await h.until(() => h.world.get('short').thing.status === 'stopped', 120000, 1000);
  const short = h.world.get('short').thing;
  assert.equal(short.reason, 'no_receiver');
  assert.match(short.detail.why, /less left than the load/);
  assert.deepEqual([short.detail.order_open, short.detail.order_left_m3, short.detail.load_m3], [true, 0.5, 1]);
  left = 0;
  h.world.command(owner, 'filled', { kind: 'transfer', to: 'their-bin', seconds: 600, order: 7 });
  await h.until(() => h.world.get('filled').thing.status === 'stopped', 120000, 1000);
  const filled = h.world.get('filled').thing;
  assert.match(filled.detail.why, /order is gone/);
  assert.deepEqual([filled.detail.order_open, filled.detail.order_left_m3], [false, 0]);
});

test('Round 6, 3: a machine discharging against a power buy order says which order and what it has given', async (t) => {
  const { makeMarket, makeMarketRuntime } = await import('../econ/market.js');
  let runtime;
  const h = await harness(t, {
    timers: { checkpoint: () => runtime?.timers.checkpoint() ?? 0, afterGrid: (...args) => runtime.timers.afterGrid(...args),
      next: (skip) => runtime?.timers.next(skip), fire: (...args) => runtime.timers.fire(...args) },
    meter: (...args) => runtime?.meter(...args), owed: (...args) => runtime?.bankFloor(...args) ?? 0,
    socket: (...args) => runtime?.socket(...args), energyDelivery: (...args) => runtime?.energyDelivery(...args),
    delivery: (...args) => runtime?.delivery(...args), ownerChanged: (...args) => runtime?.ownerChanged(...args),
  });
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  const MJ = 1e6;
  const seller = h.player('Larch'), buyer = h.player('Rowan');
  h.plot(seller, [0, 0]);
  h.plot(buyer, [200, 0]);
  h.add(make('bank', buyer, h.design('battery-bank.json'), { kind: 'placement', pos: [155, 0], time: h.time, battery_Wh: 20 * MJ / 3600 }),
    make('rover', seller, h.design('starter-buggy.json'), { pos: [50, 0], time: h.time }));
  const market = () => makeMarket({ econ: h.store.econ, world: h.world, stage: h.world }).write;
  const order = market().post(buyer, { site: 'jezero', kind: 'energy', into: 'bank', J: 3 * MJ, price_mJ_per_J: 1250, expires: h.time + 1200000 });
  market().take(seller, { id: order.id, thing: 'rover' });
  await h.until(() => h.world.get('rover').thing.current?.kind === 'discharge', 600000, 1000);
  await h.at(h.time + 5000);
  const first = h.world.get('rover', seller).thing.delivering;
  assert.equal(first.order, order.id);
  assert.equal(first.to, 'bank');
  assert.ok(first.given_J > 0, JSON.stringify(first));
  await h.at(h.time + 30000);
  // The seller sees it, on the machine's row and in its list; nobody else does.
  assert.equal(h.world.get('rover').thing.delivering, undefined);
  assert.equal(h.world.get('rover', buyer).thing.delivering, undefined);
  assert.equal(h.world.list(seller).machines.find(({ thing }) => thing.id === 'rover').thing.delivering.order, order.id);
  const later = h.world.get('rover', seller).thing;
  assert.ok(later.delivering.given_J > first.given_J + 1000, JSON.stringify([first, later.delivering, later.current?.t0 - h.time]));
  // Public machine reads, snapshots and change streams must not leak commercial tags (order ID, price, parties).
  const anon = h.world.get('rover').thing;
  assert.equal(anon.current?.power?.tag, undefined);
  assert.ok(anon.current?.power?.discharge_Wh > 0, 'physical discharge fields stay for simulation');
  assert.ok(anon.plan.length > 0 && anon.plan.every((s) => s.power?.tag === undefined), JSON.stringify(anon.plan));
  const byBuyer = h.world.get('rover', buyer).thing;
  assert.equal(byBuyer.current?.power?.tag, undefined);
  assert.ok(byBuyer.plan.every((s) => s.power?.tag === undefined));
  const snap = JSON.parse(h.world.snapshot('jezero', true, '', [155, 0], 128));
  const snapRover = snap.things.find((row) => row.id === 'rover');
  assert.ok(snapRover, 'rover appears in public snapshot');
  assert.equal(snapRover.delivering, undefined);
  assert.ok(snapRover.plan.length > 0 && snapRover.plan.every((s) => s.power?.tag === undefined), JSON.stringify(snapRover.plan));
  const changes = h.world.changes('jezero', 0);
  const roverEvents = changes.events.flatMap((e) => e.things ?? []).filter((row) => row.id === 'rover');
  assert.ok(roverEvents.length > 0, 'rover appears in public changes');
  assert.ok(roverEvents.every((row) => row.delivering === undefined && (row.plan ?? []).every((s) => s.power?.tag === undefined)));
  // Restarting mid-discharge restores the internal tag from internal_json and settles the delivery.
  runtime = null;
  h.close();
  await h.open(h.time);
  runtime = makeMarketRuntime(h.store.econ);
  runtime.attach(h.world);
  assert.equal(h.world.get('rover').thing.current?.power?.tag, undefined);
  assert.equal(h.world.get('rover', seller).thing.delivering?.order, order.id);
  await h.until(() => h.world.get('rover').thing.current?.kind !== 'discharge', 600000, 1000);
  const receipts = h.store.econ.market.deliveries('jezero', Number.MAX_SAFE_INTEGER, 50);
  assert.ok(receipts.some((r) => r.order_id === order.id && r.given_mJ > 0), JSON.stringify(receipts));
});
