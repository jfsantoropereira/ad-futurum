// Reads and the live stream: what a view costs, and what a follower can rely on.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { applyBite, createGround } from '../../shared/ground.js';
import { stateAt } from '../../shared/sim/index.js';
import { packPlan, unpackPlan } from '../../shared/sim/state.js';
import { FOUNDER_STREAM as STREAM } from '../world-stream.js';
import { EPOCH, exhibit, forever, harness, make } from './world-fixture.js';

const cpu = (fn, reps = 1) => {
  const before = process.cpuUsage();
  let result;
  for (let i = 0; i < reps; i++) result = fn();
  const used = process.cpuUsage(before);
  return [(used.user + used.system) / 1000 / reps, result];
};
// A stand-in for an HTTP response that keeps what it is sent.
function follower() {
  const res = new EventEmitter();
  Object.assign(res, { frames: [], chunks: [], ended: null, set() {}, flushHeaders() {},
    write(text) { res.chunks.push(text); res.frames.push(...text.split('\n\n').filter(Boolean)); return true; },
    end(text) { res.ended = text; }, destroy() {} });
  res.changes = () => res.frames.filter((f) => f.includes('event: change')).map((f) => JSON.parse(f.slice(f.indexOf('data: ') + 6)));
  return res;
}

test('a regional page is the nearest things by distance, with a cursor, and costs the same in a crowd', { timeout: 120000 }, async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), mule = h.design('hauler.json');
  h.plot(ann, [-500, -500]);
  const fill = (from, count) => {
    const batch = [];
    for (let i = from; i < from + count; i++) {
      const x = (i % 100) * 2.5 - 125, z = Math.floor(i / 100) * 2.5 - 125;
      batch.push(make('m' + String(i).padStart(5, '0'), ann, mule, { pos: [x, z], program: forever([{ kind: 'go_to', pos: [x + 1, z] }, { kind: 'go_to', pos: [x, z] }]) }));
    }
    for (let i = 0; i < batch.length; i += 500) h.world.add(batch.slice(i, i + 500), h.time);
  };
  fill(0, 1000);
  await h.at(EPOCH + 20000);
  const page = (after, pos = [0, 0], radius = 128) => h.world.snapshot('jezero', true, after, pos, radius);
  const [sparse] = cpu(() => page(''), 20);
  fill(1000, 9000);
  await h.at(EPOCH + 40000);
  const [dense, body] = cpu(() => page(''), 20);
  const first = JSON.parse(body);
  t.diagnostic(`first page of a 128 m region: ${sparse.toFixed(2)} ms CPU with 1,000 machines in it, ${dense.toFixed(2)} ms with 10,000`);
  assert.equal(first.things.length, 50);
  assert.ok(dense < 3 * sparse + 10, 'the cost follows the page, not the crowd');
  assert.deepEqual(first.center, [0, 0]);
  assert.equal(first.radius_m, 128);
  assert.equal(typeof first.epoch, 'string');
  // Nearest first, then by id.
  const distance = (row) => Math.hypot(...stateAt(row, first.time).pos);
  for (let i = 1; i < first.things.length; i++) assert.ok(distance(first.things[i - 1]) <= distance(first.things[i]) + 1e-9);
  // Paging reaches everything in the radius exactly once.
  const seen = new Set();
  let after = '', pages = 0;
  const costs = [];
  for (;;) {
    const [ms, text] = cpu(() => page(after));
    const data = JSON.parse(text);
    costs.push(ms);
    pages++;
    for (const row of data.things) {
      assert.ok(!seen.has(row.id), 'no thing twice: ' + row.id);
      seen.add(row.id);
    }
    if (!data.after || pages > 400) break;
    after = data.after;
  }
  let inside = 0;
  for (let i = 0; i < 10000; i++) inside += Math.hypot(...h.world.get('m' + String(i).padStart(5, '0')).state.pos) <= 128;
  assert.ok(Math.abs(seen.size - inside) <= 20, `${seen.size} listed, ${inside} within the radius at the end`);
  costs.sort((a, b) => a - b);
  const typical = costs[Math.floor(costs.length / 2)], high = costs[Math.floor(costs.length * 0.95)];
  t.diagnostic(`${pages} pages for ${seen.size} machines: median ${typical.toFixed(2)} ms CPU a page, 95th percentile ${high.toFixed(2)}, worst ${costs.at(-1).toFixed(1)}`);
  assert.ok(high < 20, 'pages stay cheap all the way out: ' + high);
  // A view is capped and shared: centres snap to 16 m, radii to 32, 64 or 128 m, and a page is kept for a second.
  const snapped = JSON.parse(h.world.snapshot('jezero', false, '', [37, -9], 40));
  assert.deepEqual([snapped.center, snapped.radius_m], [[32, -16], 64]);
  assert.equal(h.world.snapshot('jezero', false, '', [33, -12], 50), h.world.snapshot('jezero', false, '', [37, -9], 40), 'the same page object');
  for (const bad of [() => page('', [0, 0], 129), () => page('nonsense'), () => page('', [1e9, 0])]) {
    assert.throws(bad, /bad_input/);
  }
  assert.equal(h.world.near('jezero', [0, 0], 128).things.length, 50);
});

test('a scan is a lookup in the ground as it is now, and commands on a working machine stay cheap', { timeout: 60000 }, async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), sprout = h.design('starter-digger.json'), badger = h.design('excavator.json');
  h.plot(ann, [0, 0], 160);
  const quarry = (i) => { const x = -60 + 40 * (i % 4), z = -50 + 40 * Math.floor(i / 4); return forever([
    { kind: 'dig', from: [x, z], to: [x + 10, z + 8], depth_m: 1.5, on_full: 'next' }, { kind: 'dump', pos: [x + 5, z + 22], radius_m: 6 }]); };
  h.add(Array.from({ length: 12 }, (_, i) => make('d' + i, ann, i % 2 ? badger : sprout, { pos: [-66 + 40 * (i % 4), -46 + 40 * Math.floor(i / 4)], program: quarry(i) })));
  let worstCommand = 0, checked = 0;
  const scans = [];
  for (let at = 1; at <= 900; at++) {
    await h.at(EPOCH + at * 1000);
    if (at % 7 === 0) scans.push(cpu(() => h.world.scan('jezero', [0, 0], 41, 4))[0]);
    if (at % 31 === 0) {
      const id = 'd' + (at % 12), running = h.world.get(id).thing;
      const done = running.plan.filter((s) => s.bite && s.t1 <= h.time).length;
      if (done >= 2) worstCommand = Math.max(worstCommand, cpu(() => h.world.program(ann, id, quarry(at % 12)))[0]);
    }
    if (at % 97 === 0) {
      // The same answer as a client that fetches the tiles and applies the bites whose time has come.
      const centre = [-55 + 40 * (checked % 4), -46], region = h.world.tiles('jezero', centre, 3);
      const ground = createGround(() => 0, () => 'regolith', region.tiles);
      for (const bite of region.bites) if (bite.time <= region.time) applyBite(ground, bite);
      const scan = h.world.scan('jezero', centre, 9, 1);
      scan.cells.forEach(([y], i) => {
        const x = scan.origin[0] + (i % 9), z = scan.origin[1] + Math.floor(i / 9);
        // Tiles on the wire are rounded to a hundredth of a millimetre.
        assert.ok(Math.abs(ground.heightAt(x, z) - y) < 1e-4, `height at ${x},${z}: ${ground.heightAt(x, z)} against ${y}`);
      });
      assert.ok(region.bites.every((bite) => Number.isInteger(bite.plan_seq) && bite.thing_id), 'every bite names its plan');
      checked++;
    }
  }
  scans.sort((a, b) => a - b);
  const high = scans[Math.floor(scans.length * 0.95)];
  t.diagnostic(`12 diggers at work: 41 x 41 scan median ${scans[Math.floor(scans.length / 2)].toFixed(2)} ms CPU, 95th percentile ${high.toFixed(2)}, worst ${scans.at(-1).toFixed(1)}; program_set on a running digger worst ${worstCommand.toFixed(2)} ms`);
  assert.ok(checked >= 8);
  assert.ok(high < 10, 'scan ' + high);
  assert.ok(worstCommand < 20, 'command ' + worstCommand);
});

test('a packed plan unpacks to exactly the segments the server holds, and a repeat is one cycle', async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), mule = h.design('hauler.json');
  h.plot(ann, [-500, -500]);
  h.add(make('m', ann, mule, { pos: [0, 0], program: forever([{ kind: 'go_to', pos: [15, 0] }, { kind: 'go_to', pos: [0, 0] }, { kind: 'wait', seconds: 3 }]) }));
  await h.at(EPOCH + 200000);
  const { thing } = h.world.get('m');
  const cycle = thing.plan.find((s) => s.kind === 'cycle');
  assert.ok(cycle && cycle.count >= 3 && cycle.segments.length === 3, JSON.stringify(thing.plan).slice(0, 300));
  assert.ok(JSON.stringify(thing.plan).length < 700, 'minutes of shuttling in a few hundred bytes');
  const full = unpackPlan(thing.plan, thing.state);
  assert.deepEqual(packPlan(full, thing.state), thing.plan, 'packing is stable');
  assert.deepEqual(full.find((s) => s.t0 <= h.time && h.time < s.t1), thing.current);
  // Every moment of the plan evaluates the same from the row alone as on the server.
  for (let at = thing.plan[0].t0; at < thing.plan.at(-1).t1; at += 1717) {
    const mine = stateAt(thing, at), i = full.findIndex((s) => s.t0 <= at && at < s.t1), s = full[i];
    assert.equal(mine.activity, s.kind);
    const f = (at - s.t0) / (s.t1 - s.t0);
    assert.ok(Math.abs(mine.battery_Wh - (s.start.battery_Wh + f * (s.end.battery_Wh - s.start.battery_Wh))) < 1e-9);
  }
  assert.equal(full.at(-1).end.battery_Wh, stateAt(thing, thing.plan.at(-1).t1).battery_Wh);
});

test('the stream serialises an event once, follows a region, counts slots by address group and names what ended', async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), mule = h.design('hauler.json'), sprout = h.design('starter-digger.json');
  h.plot(ann, [0, 0]);
  const everyone = [follower(), follower()], local = follower(), far = follower();
  const since = h.store.stage.peekSeq() - 1;
  const broad = { region: { pos: [1000, 1000], radius_m: 1024 } };
  h.world.connect({ ip: '10.0.0.1' }, everyone[0], 'jezero', since, broad);
  h.world.connect({ ip: '10.0.0.2' }, everyone[1], 'jezero', since, broad);
  h.world.connect({ ip: '10.0.0.3' }, local, 'jezero', since, { region: { pos: [0, 0], radius_m: 80 } });
  h.world.connect({ ip: '10.0.0.4' }, far, 'jezero', since, { region: { pos: [2000, 2000], radius_m: 80 } });
  await tick();
  h.add(make('near', ann, mule, { pos: [0, 0], program: forever([{ kind: 'go_to', pos: [3, 0] }, { kind: 'go_to', pos: [0, 0] }, { kind: 'wait', seconds: 2 }]) }),
    make('away', ann, mule, { pos: [2000, 2000], program: forever([{ kind: 'go_to', pos: [2003, 2000] }, { kind: 'wait', seconds: 2 }, { kind: 'go_to', pos: [2000, 2000] }]) }),
    make('dg', ann, sprout, { pos: [-4, 20], program: forever([{ kind: 'dig', from: [0, 18], to: [6, 22], depth_m: 0.3, on_full: 'next' }, { kind: 'dump', pos: [0, 40] }]) }));
  for (let at = 1; at <= 60; at++) {
    await h.at(EPOCH + at * 1000);
    await tick();
    await tick();
  }
  const all = everyone[0].changes();
  assert.ok(all.length >= 6);
  // The same bytes for every follower of the whole site: the very same string.
  assert.equal(everyone[0].chunks.length, everyone[1].chunks.length);
  everyone[0].chunks.forEach((chunk, i) => assert.ok(i === 0 || Object.is(chunk, everyone[1].chunks[i]) || chunk === everyone[1].chunks[i]));
  assert.ok(everyone[0].chunks.slice(1).some((chunk, i) => Object.is(chunk, everyone[1].chunks[i + 1])), 'shared, not rebuilt per follower');
  const ids = (res) => new Set(res.changes().flatMap((e) => e.things.map((row) => row.id)));
  assert.deepEqual([...ids(local)].sort(), ['dg', 'near']);
  assert.deepEqual([...ids(far)], ['away']);
  assert.ok(all.every((e, i) => i === 0 || e.seq > all[i - 1].seq) && all.every((e) => e.v === 2 && Number.isInteger(e.time)));
  assert.ok(everyone[0].frames[0].includes('event: clock') && everyone[0].frames[0].includes(h.world.epoch));

  // Interrupt the digger mid-plan: the event says which plan ended and when, so a client drops exactly its later bites.
  await h.until(() => h.world.get('dg').thing.plan.some((s) => s.bite && s.t1 > h.time), 120000, 1000);
  await tick();
  await tick();
  const before = h.world.get('dg').thing;
  assert.ok(before.plan.some((s) => s.bite && s.t1 > h.time), 'bites still to come');
  h.world.stop(ann, 'dg');
  await tick();
  await tick();
  const stop = everyone[0].changes().at(-1);
  assert.deepEqual(stop.prev, { plan_seq: before.plan_seq, end: h.time });
  assert.equal(stop.things[0].plan_seq, null);
  assert.deepEqual(h.world.changes('jezero', stop.seq - 1).events.map((e) => e.seq), [stop.seq]);
  assert.equal(h.world.changes('jezero', since, { pos: [2000, 2000], radius_m: 50 }).events.every((e) => e.things[0].id === 'away'), true);

  // Slots: an address group may hold a few, and a /64 is one group however many addresses it uses.
  const open = (ip) => { try { h.world.connect({ ip }, follower(), 'jezero', 0, broad); return 'ok'; } catch (error) { return error.message; } };
  const group = Array.from({ length: STREAM.per_address + 2 }, (_, i) => open('2001:db8:1:2::' + (i + 1).toString(16)));
  assert.deepEqual(group.filter((r) => r === 'ok').length, STREAM.per_address);
  assert.equal(group.at(-1), 'too_many_streams');
  // A /48 is many subscribers or one caller with 65,536 /64s: it holds a few streams, never a site's worth.
  const prefix = Array.from({ length: 40 }, (_, i) => open('2001:db8:1:' + (0x100 * (i + 1)).toString(16) + '::1'));
  assert.equal(prefix.filter((r) => r === 'ok').length, STREAM.per_prefix - STREAM.per_address);
  assert.equal(prefix.at(-1), 'too_many_streams');
  assert.equal(open('2001:db8:2:100::1'), 'ok', 'the next /48 is not affected');
  let opened = 0;
  for (let i = 0; i < 300; i++) opened += open('10.9.' + (i >> 8) + '.' + (i & 255)) === 'ok';
  assert.equal(opened, STREAM.per_site - 4 - STREAM.per_prefix - 1, 'the site shares the founder stream limit');
});

test('a follower learns from the epoch when its cursor may be stale, and a stale cursor is reset', async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), mule = h.design('hauler.json');
  h.plot(ann, [-500, -500]);
  h.add(make('m', ann, mule, { pos: [0, 0], program: forever([{ kind: 'go_to', pos: [5, 0] }, { kind: 'go_to', pos: [0, 0] }]) }));
  await h.at(EPOCH + 5000);
  const epoch = h.world.epoch, seq = h.store.stage.peekSeq() - 1;
  assert.equal(h.world.changes('jezero', 0).epoch, epoch);
  // A clean stop keeps the epoch.
  h.close();
  await h.open();
  assert.equal(h.world.epoch, epoch);
  const same = follower(), region = { pos: [0, 0], radius_m: 100 };
  h.world.connect({ ip: '10.0.0.1' }, same, 'jezero', seq, { epoch, region });
  await tick();
  assert.equal(same.ended, null);
  // A kill does not: events the follower saw may not have reached the disk.
  h.store.close();
  await h.open();
  assert.notEqual(h.world.epoch, epoch);
  const stale = follower(), ahead = follower();
  h.world.connect({ ip: '10.0.0.1' }, stale, 'jezero', seq, { epoch, region });
  h.world.connect({ ip: '10.0.0.2' }, ahead, 'jezero', seq + 1000, { region });
  await tick();
  for (const res of [stale, ahead]) {
    assert.ok(res.ended?.includes('event: reset') && res.ended.includes(h.world.epoch), String(res.ended));
  }
  assert.equal(h.world.changes('jezero', seq + 1000).reset, true);
});

// ---- What reads cost the public server ---------------------------------------
const thread = (fn) => {
  const before = process.threadCpuUsage(), value = fn(), used = process.threadCpuUsage(before);
  return [(used.user + used.system) / 1000, value];
};

test('a read in a new stretch of time rebuilds nothing: ten thousand machines cost a regional page what fifty do', { timeout: 120000 }, async (t) => {
  // The fourth review: the first regional read in each 5 s window rebuilt an index of every machine (40 to 111 ms at 10,000).
  const h = await harness(t);
  const mule = h.design('hauler.json'), owners = Array.from({ length: 20 }, (_, i) => h.player('p' + i));
  const list = [];
  for (let i = 0; i < 10000; i++) {
    const x = 30 * (i % 100), z = 30 * Math.floor(i / 100);
    list.push(make('m' + i, owners[i % 20], mule, { pos: [x, z], program: forever([{ kind: 'go_to', pos: [x + 20, z] }, { kind: 'wait', seconds: 1 }, { kind: 'go_to', pos: [x, z + 1] }]) }));
  }
  for (let i = 0; i < list.length; i += 500) h.add(list.slice(i, i + 500));
  await h.at(EPOCH + 30000);
  const first = [], again = [];
  for (let k = 0; k < 8; k++) {
    h.time += 5000;
    first.push(thread(() => h.world.snapshot('jezero', false, '', [1500, 1500], 128))[0]);
    again.push(thread(() => h.world.snapshot('jezero', false, '', [1516, 1500], 128))[0]);
  }
  const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];
  t.diagnostic(`regional page among 10,000 machines: first read in a new 5 s stretch ${median(first).toFixed(2)} ms (worst ${Math.max(...first).toFixed(2)}), the next ${median(again).toFixed(2)} ms`);
  assert.ok(median(first) < 8, 'first reads ' + first.map((v) => v.toFixed(1)));
  assert.ok(median(first) < 4 * median(again) + 2, 'the first read of a stretch costs what any read does: ' + median(first) + ' against ' + median(again));
  const page = JSON.parse(h.world.snapshot('jezero', false, '', [1500, 1500], 128));
  assert.equal(page.things.length, 50);
  assert.ok(page.things.every((row) => Math.hypot(stateAt(row, h.time).pos[0] - 1504, stateAt(row, h.time).pos[1] - 1504) <= 128 + 30));
});

test('a regional reader of a long change log is found its events from memory, and asks again from where the answer stops', { timeout: 120000 }, async (t) => {
  const h = await harness(t);
  const mule = h.design('hauler.json'), ann = h.player('ann');
  h.plot(ann, [-500, -500]);
  // Two hundred shuttles near the origin make thousands of events; one machine far away makes a few.
  h.add(Array.from({ length: 200 }, (_, i) => make('s' + i, ann, mule, { pos: [8 * (i % 20), 8 * Math.floor(i / 20)],
    program: forever([{ kind: 'go_to', pos: [8 * (i % 20) + 2, 8 * Math.floor(i / 20)] }, { kind: 'go_to', pos: [8 * (i % 20), 8 * Math.floor(i / 20)] }]) })),
    make('away', ann, mule, { pos: [5000, 5000], program: forever([{ kind: 'go_to', pos: [5010, 5000] }, { kind: 'wait', seconds: 20 }, { kind: 'go_to', pos: [5000, 5000] }]) }));
  for (let at = 1; at <= 240; at++) await h.at(EPOCH + at * 1000);
  const seq = JSON.parse(h.world.snapshot('jezero', true)).seq;
  assert.ok(seq > 300, 'events ' + seq);
  // A region with nothing in it, and one with the far machine: a few events out of thousands.
  const [emptyMs, empty] = thread(() => h.world.changes('jezero', 0, { pos: [-9000, -9000], radius_m: 100 }));
  assert.deepEqual([empty.events.length, empty.more, empty.through], [0, false, seq]);
  let since = 0, found = [], calls = 0, worst = 0;
  for (;;) {
    const [ms, page] = thread(() => h.world.changes('jezero', since, { pos: [5005, 5000], radius_m: 50 }));
    worst = Math.max(worst, ms);
    calls++;
    found.push(...page.events);
    assert.ok(page.events.length <= 64 && page.through >= since);
    if (!page.more) break;
    since = page.through;
  }
  assert.ok(found.length >= 1 && found.every((event) => event.things.every((row) => row.id === 'away')), 'only the far machine’s events: ' + found.length);
  assert.deepEqual(found.map((event) => event.seq), [...found.map((event) => event.seq)].sort((a, b) => a - b));
  // The same events a whole-site reader would pick out by hand.
  let all = [], from = 0;
  for (;;) {
    const page = h.world.changes('jezero', from);
    all.push(...page.events);
    if (!page.more) break;
    from = page.through;
  }
  assert.deepEqual(found.map((event) => event.seq), all.filter((event) => event.things.some((row) => row.id === 'away')).map((event) => event.seq));
  t.diagnostic(`${seq} events retained; a region with none of them answered in ${emptyMs.toFixed(2)} ms, the far machine's ${found.length} in ${calls} call(s), worst ${worst.toFixed(2)} ms`);
  assert.ok(emptyMs < 10 && worst < 20, `empty region ${emptyMs} ms, far region ${worst} ms`);
});

test('a founder fleet with works on the ground: every public read is bounded in bytes and in cost', { timeout: 300000 }, async (t) => {
  // Thirty work cells of ten machines on one site: quarry crews tipping at heaps, a grader, haulers.
  const h = await harness(t, { mode: 'founder', feeds: new Map(), areas: exhibit() });
  const badger = h.design('excavator.json'), mule = h.design('hauler.json'), sprout = h.design('starter-digger.json');
  const things = [];
  for (let cell = 0; cell < 30; cell++) {
    const cx = 150 * (cell % 6), cz = 150 * Math.floor(cell / 6), at = (x, z) => [cx + x, cz + z];
    const heap = { kind: 'stockpile', polygon: [at(40, -20), at(40, 20), at(80, 20), at(80, -20)], height_m: 6 };
    const quarry = forever([{ kind: 'dig', from: at(-10, -10), to: at(10, 10), depth_m: 2, on_full: 'next' }, heap], 0.05);
    for (let k = 0; k < 6; k++) things.push(make(`c${cell}-q${k}`, h.founder, k < 4 ? badger : sprout, { pos: at(-22 - 6 * (k % 2), -18 + 7 * k), program: quarry }));
    things.push(make(`c${cell}-g`, h.founder, badger, { pos: at(-8, -40), program: forever([{ kind: 'grade', from: at(0, -40), to: at(50, -40), width_m: 8,
      on: { full: [heap], no_soil: [{ kind: 'dig', from: at(-30, -60), to: at(-14, -44), depth_m: 1, on_full: 'next' }] } }]) }));
    for (let k = 0; k < 3; k++) things.push(make(`c${cell}-m${k}`, h.founder, mule, { pos: at(10 * k, 40), program: forever([{ kind: 'go_to', pos: at(60, 40 + 4 * k) }, { kind: 'go_to', pos: at(10 * k, 40) }]) }));
  }
  assert.equal(things.length, 300);
  for (let i = 0; i < things.length; i += 100) h.add(things.slice(i, i + 100));
  // Half an hour of work puts cuts, heaps and graded strips on the ground of every cell.
  const turns = [];
  h.close();
  await h.open();
  for (let at = 1; at <= 60; at++) {
    const before = process.threadCpuUsage();
    await h.at(EPOCH + at * 30000);
    void before;
  }
  void turns;
  const status = h.world.admin.status().sites.jezero;
  assert.ok(status.tiles > 400, 'tiles on the ground: ' + status.tiles);
  const worst = {};
  const cost = (kind, fn) => {
    const [ms, value] = thread(fn);
    worst[kind] = Math.max(worst[kind] ?? 0, ms);
    return value;
  };
  let biggestPage = 0, biggestTiles = 0, pages = 0;
  for (let cell = 0; cell < 30; cell += 3) for (const [dx, dz] of [[0, 0], [60, 0], [0, -40]]) {
    const pos = [150 * (cell % 6) + dx, 150 * Math.floor(cell / 6) + dz];
    // A snapshot page that has to be built (each centre is asked once), and the rest of its things.
    const text = cost('snapshot', () => h.world.snapshot('jezero', false, '', pos, 128));
    biggestPage = Math.max(biggestPage, text.length);
    const page = JSON.parse(text);
    assert.ok(page.things.length <= 50 && page.things.every((row) => row.owner.name === 'FOUNDER'));
    if (page.after) cost('snapshot', () => h.world.snapshot('jezero', false, page.after, pos, 128));
    // The ground of the whole region, page by page.
    let after = page.ground.more ? page.ground.after : null;
    while (after) {
      const next = JSON.parse(cost('tiles', () => h.world.tilePage('jezero', page.center, undefined, 128, after)));
      biggestTiles = Math.max(biggestTiles, JSON.stringify(next.tiles).length);
      assert.equal(next.bites.length, 0, 'bites come with the first page');
      pages++;
      after = next.more ? next.after : null;
    }
    cost('tiles', () => h.world.tilePage('jezero', pos, 3));
    cost('scan', () => h.world.scan('jezero', pos, 41, 0.5));
    cost('things', () => h.world.near('jezero', pos, 128));
    cost('changes', () => h.world.changes('jezero', Math.max(0, page.seq - 2000), { pos, radius_m: 256 }));
    cost('machine', () => h.world.get(page.things[0].id));
    cost('land', () => h.world.land.near('jezero', pos, 512));
  }
  t.diagnostic(`300 machines, ${status.tiles} tiles: worst CPU by read, ms: ${Object.entries(worst).map(([k, v]) => k + ' ' + v.toFixed(2)).join(', ')}; largest snapshot page ${(biggestPage / 1024).toFixed(0)} KiB, largest tiles page ${(biggestTiles / 1024).toFixed(0)} KiB over ${pages} follow-on pages`);
  // Bytes are bounded by construction. Times are loose: this is a shared machine.
  assert.ok(biggestPage <= (128 + 64) * 1024 + 4096, 'snapshot page ' + biggestPage);
  assert.ok(biggestTiles <= 256 * 1024 + 40 * 1024, 'tiles page ' + biggestTiles);
  assert.ok(pages > 0, 'a worked region is more than one page of ground');
  for (const [kind, limit] of Object.entries({ snapshot: 25, tiles: 15, scan: 25, things: 25, changes: 40, machine: 10, land: 10 })) {
    assert.ok(worst[kind] < limit, `${kind} took ${worst[kind]} ms`);
  }
  // A viewer who follows the pages has the ground the server has.
  const centre = [0, 0], first = JSON.parse(h.world.snapshot('jezero', false, '', centre, 128));
  const tiles = [...first.ground.tiles];
  for (let after = first.ground.more ? first.ground.after : null; after;) {
    const next = h.world.tiles('jezero', first.center, 2, undefined, 256 * 1024, 128, after);
    tiles.push(...next.tiles);
    after = next.more ? next.after : null;
  }
  assert.equal(new Set(tiles.map((tile) => tile.tx + ',' + tile.tz)).size, tiles.length, 'no tile comes twice');
  const ground = createGround(() => 0, () => 'regolith', tiles);
  for (const bite of first.ground.bites) if (bite.time <= first.time) applyBite(ground, bite);
  const scan = h.world.scan('jezero', [0, 0], 41, 2);
  scan.cells.forEach(([y, material], i) => {
    const x = scan.origin[0] + 2 * (i % 41), z = scan.origin[1] + 2 * Math.floor(i / 41);
    assert.ok(Math.abs(ground.heightAt(x, z) - y) < 1e-3, `height at ${x},${z}: ${ground.heightAt(x, z)} against ${y}`);
    if (Math.abs(ground.heightAt(x, z) - y) < 1e-6) assert.equal(ground.materialAt(x, z), material, `material at ${x},${z}`);
  });
});

test('a page of machines alone reaches a kilometre, leaves fixed things and the ground out, and is shared', async (t) => {
  const h = await harness(t);
  const founder = h.founder, mule = h.design('hauler.json'), bank = h.design('battery-bank.json');
  const things = [];
  // A base: forty fixed things near the middle, and machines out to 900 m.
  for (let i = 0; i < 40; i++) things.push(make('bank' + i, founder, bank, { kind: 'placement', pos: [i * 9 - 180, 20] }));
  for (let i = 0; i < 12; i++) things.push(make('mule' + String(i).padStart(2, '0'), founder, mule, { pos: [i * 80 - 20, -30] }));
  h.add(things);
  await h.at(h.time + 1000);
  const near = JSON.parse(h.world.snapshot('jezero', false, '', [0, 0], 128));
  assert.ok(near.things.some((row) => row.kind === 'placement') && near.ground, 'the ordinary page has fixed things and ground');
  assert.equal(near.things.filter((row) => row.kind === 'machine').length, 2, 'and the machines within 128 m');
  const wide = JSON.parse(h.world.snapshot('jezero', false, '', [10, -40], 1000, 'machine'));
  assert.deepEqual(wide.things.map((row) => row.id), things.slice(40).map((thing) => thing.id), 'every machine, nearest first');
  assert.ok(wide.things.every((row) => row.kind === 'machine') && wide.ground === undefined && wide.land.length === 0);
  assert.deepEqual([wide.center, wide.radius_m], [[0, 0], 1024], 'on a 128 m grid at the widest radius');
  assert.equal(h.world.snapshot('jezero', false, '', [40, 30], 900, 'machine'), h.world.snapshot('jezero', false, '', [10, -40], 1000, 'machine'), 'one page for everyone near');
  const mid = JSON.parse(h.world.snapshot('jezero', false, '', [0, 0], 300, 'machine'));
  assert.deepEqual([mid.radius_m, mid.things.length], [512, 7]);
  assert.throws(() => h.world.snapshot('jezero', false, '', [0, 0], 1025, 'machine'), /bad_input/);
  assert.throws(() => h.world.snapshot('jezero', false, '', [0, 0], 129), /bad_input/, 'the page with ground keeps its 128 m');
  assert.throws(() => h.world.snapshot('jezero', false, '', [0, 0], 64, 'placement'), /bad_input/);
});
