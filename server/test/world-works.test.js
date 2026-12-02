// Founder works on real ground: digging on slopes, stance, crews, heaps, feed
// bins, graded strips and sintered pads, and the same answer however time is stepped.
import assert from 'node:assert/strict';
import { mkdir, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { machineModel, slopeLimit, stability } from '../../shared/sim/model.js';
import { SINTER } from '../../shared/sim/soil.js';
import { testTerrain } from '../../shared/sim/terrain.js';
import { LAND } from '../world-land.js';
import { seedSeason0 } from '../season0.js';
import { digest, EPOCH, exhibit, forever, harness, make, readMeter, sameDigest, soilBalance, temp } from './world-fixture.js';
import { root } from './fixture.js';

const HOUR = 3600000;
const at = (h, x, z) => h.world.scan('jezero', [x, z], 1, 1).cells[0];
const founderWorld = (t, options = {}) => harness(t, { mode: 'founder', feeds: new Map(), areas: exhibit(), ...options });
const metered = (h, id, kind) => readMeter(h.dir).filter((r) => r.thing_id === id && (kind === undefined || r.kind === kind))
  .reduce((sum, r) => sum + r.mJ, 0);
/** Step until every listed machine has stopped, or `limit` ms. Returns statuses seen on the way, by machine. */
async function watch(h, ids, limit, step = 20000, each) {
  const seen = new Map(ids.map((id) => [id, new Map()]));
  const from = h.time;
  while (h.time - from < limit) {
    await h.at(h.time + step);
    let running = 0;
    for (const id of ids) {
      const now = h.world.get(id), key = now.thing.status === 'running' ? now.state.activity : now.thing.status + ':' + now.thing.reason;
      seen.get(id).set(key, (seen.get(id).get(key) ?? 0) + 1);
      if (now.thing.status !== 'stopped') running++;
      each?.(id, now);
    }
    if (!running) break;
  }
  return seen;
}
const share = (seen, key) => {
  let total = 0, hit = 0;
  for (const counts of seen.values()) for (const [k, n] of counts) { total += n; if (k === key) hit += n; }
  return hit / total;
};

test('a pit on a slope is dug to the end and the digger drives out, from the uphill side or from the side the ground chooses', { timeout: 240000 }, async (t) => {
  // The ground rises 8% to the east. The fourth review's case: entry on the uphill (east) side.
  for (const [entry, file, side, depth] of [['east', 'excavator.json', 10, 1], [undefined, 'excavator.json', 10, 1], ['east', 'starter-digger.json', 5, 0.5], ['north', 'pathfinder-rover.json', 5, 0.5]]) {
    const h = await founderWorld(t, { provider: testTerrain({ slope: [0.08, 0] }) });
    const digger = h.design(file), half = side / 2;
    h.add(make('dg', h.founder, digger, { pos: [-half - 14, 0], program: forever([
      { kind: 'dig', from: [-half, -half], to: [half, half], depth_m: depth, on_full: 'next', ...(entry && { entry }) },
      { kind: 'dump', pos: [0, half + 22], radius_m: 14 }]) }));
    const reasons = new Set();
    await watch(h, ['dg'], 30 * HOUR, 30000, (_id, now) => { if (now.thing.reason) reasons.add(now.thing.reason); });
    const end = h.world.get('dg'), label = `${file} ${side} m, entry ${entry ?? 'chosen'}`;
    assert.equal(end.thing.status + '/' + end.thing.reason, 'stopped/nothing_to_dig', label + ' after ' + (h.time - EPOCH) / HOUR + ' h');
    assert.ok(!reasons.has('no_exit') && !reasons.has('dig_blocked'), label + ' saw ' + [...reasons]);
    assert.ok(Math.abs(end.state.pos[0]) > half || Math.abs(end.state.pos[1]) > half, label + ': the machine is outside its pit');
    // The far end from the entry is dug: to the depth asked, or as deep as a ramp the machine can climb reaches there
    // (digging downhill, the ramp gains on the ground by its grade less the slope's, at least a tenth).
    const low = entry ? (entry === 'east' ? [-half + 1.5, 0] : [0, half - 1.5]) : [half - 1.5, 0];
    const reached = 0.08 * low[0] - at(h, ...low)[0];
    assert.ok(reached > 0.7 * Math.min(depth, 0.1 * (side - 1.5)), label + ': depth at the far end ' + reached);
    if (!entry) {
      // Left to the ground, the entry is the low (west) side: its edge is uncut and the east end is deep.
      assert.ok(Math.abs(at(h, -half, 0)[0] - 0.08 * -half) < 0.05, 'the low edge is the mouth');
    }
    assert.ok(Math.abs(soilBalance(h).sum) < 1e-9, label + ': soil is conserved');
  }
});

test('a machine is stood on its wheels everywhere: across a slope it holds or it does not go, loaded or empty', async (t) => {
  // A bank falling to the north at `fall`; the machine is asked to drive along it.
  const along = async (fall, load) => {
    const h = await founderWorld(t, { provider: testTerrain({ slope: [0, fall] }) });
    const mule = h.design('hauler.json'), m = make('m', h.founder, mule, { pos: [0, 0] });
    if (load) m.state.soil = [0, load];
    h.add(m);
    h.world.admin.command('m', { kind: 'go_to', pos: [100, 0] });
    await h.at(EPOCH + 600000);
    const now = h.world.get('m');
    return now.thing.reason + '@' + Math.round(now.state.pos[0]);
  };
  // The fourth review: a Mule along a 45 degree cross slope reported `done`.
  assert.equal(await along(1, 0), 'no_path@0');
  assert.equal(await along(0.1, 0), 'done@100', 'a gentle cross slope is driven');
  assert.equal(await along(0.1, 9.7), 'done@100');
  // A full hopper raises the centre of mass: what the empty machine crosses, the full one refuses.
  assert.equal(await along(0.33, 0), 'done@100');
  assert.equal(await along(0.33, 9.7), 'no_path@0');
  // Straight up the same bank the limit is the grade, as before.
  const h = await founderWorld(t, { provider: testTerrain({ slope: [0, 0.6] }) });
  h.add(make('m', h.founder, h.design('hauler.json'), { pos: [0, 0] }));
  h.world.admin.command('m', { kind: 'go_to', pos: [0, 60] });
  await h.at(EPOCH + 600000);
  assert.equal(h.world.get('m').thing.reason, 'no_path');
});

test('a long machine is stood on each axle and on its belly: it climbs a long ramp, not a short steep bank or a crest that grounds it', async (t) => {
  // Flat ground, then the shape `height` gives it across x = 10..30 m. A Mule is sent from x = 0 to x = 40.
  const cross = async (height, change) => {
    const h = await founderWorld(t, { provider: testTerrain({ height }) });
    const mule = h.design('hauler.json', change);
    h.add(make('m', h.founder, mule, { pos: [0, 0] }));
    h.world.admin.command('m', { kind: 'go_to', pos: [40, 0] });
    await h.at(EPOCH + 1800000);
    const now = h.world.get('m');
    return { at: now.thing.reason + '@' + Math.round(now.state.pos[0]), model: machineModel(mule.stats, JSON.parse(mule.json)) };
  };
  // A 1.2 m bank within 2 m (60%). Stood on the mean of its wheels the 3.75 m Mule only ever sees
  // half of that, inside its grade and its pitch, but its front axle alone climbs 60%.
  const bank = await cross((x) => 1.2 * Math.min(1, Math.max(0, (x - 20) / 2)));
  const limit = slopeLimit(bank.model, 0, 'regolith') * 0.98, wheelbase = bank.model.wheelbase_m;
  assert.ok(0.6 * 2 / Math.max(2, wheelbase) < limit && 1.2 / wheelbase < stability(bank.model).pitch && 0.6 > limit);
  assert.equal(bank.at, 'no_path@0');
  // The same rise and more as a long ramp under the limit is driven, over its foot and its crest.
  const ramp = await cross((x) => 0.25 * Math.min(16, Math.max(0, x - 12)));
  assert.ok(0.25 < limit);
  assert.equal(ramp.at, 'done@40');
  // A ridge whose sides are inside the grade: straddling its crest, the axles stand 0.3 x 1.875 m
  // below it. The Mule's belly is 0.9 m up and clears it; with the frame let down to 0.3 m it grounds.
  const ridge = (x) => Math.max(0, 1.5 - 0.3 * Math.abs(x - 20));
  const high = await cross(ridge);
  assert.ok(Math.abs(high.model.clearance_m - 0.9) < 1e-9 && 0.3 * wheelbase / 2 < 0.9);
  assert.equal(high.at, 'done@40');
  const low = await cross(ridge, (raw) => {
    raw.parts[0].pos[1] = 0.8;
    raw.parts[0].size[1] = 1;
  });
  assert.ok(Math.abs(low.model.clearance_m - 0.3) < 1e-9 && 0.3 * low.model.wheelbase_m / 2 > 0.3);
  assert.equal(low.at, 'no_path@0');
});

test('nothing is dug or tipped under a machine that will be standing there when the bite lands', { timeout: 120000 }, async (t) => {
  for (const order of ['visitor first', 'digger first']) {
    const h = await founderWorld(t);
    const sprout = h.design('starter-digger.json'), pup = h.design('starter-buggy.json');
    const target = [13.125, -0.1];
    h.add(make('dig', h.founder, sprout, { pos: [-5, 0] }), make('pup', h.founder, pup, { pos: [target[0], target[1] + 8] }));
    const go = () => h.world.admin.command('pup', { kind: 'go_to', pos: target });
    const cut = () => h.world.admin.command('dig', { kind: 'dig', from: [0, -0.4], to: [20, 0.4], depth_m: 0.3, entry: 'west' });
    // The visitor is still moving when the cut is planned (first order), or sets off while the cut is pending (second).
    if (order === 'visitor first') { go(); await h.at(h.time + 1); cut(); } else { cut(); await h.at(h.time + 4000); go(); }
    let first = null, fell = 0, waited = false;
    for (let n = 0; n < 200; n++) {
      await h.at(h.time + 3000);
      const now = h.world.get('pup');
      waited ||= now.thing.status === 'waiting' && now.thing.reason === 'reserved';
      if (Math.hypot(now.state.pos[0] - target[0], now.state.pos[1] - target[1]) > 0.01) continue;
      const y = at(h, ...target)[0];
      first ??= y;
      fell = Math.max(fell, first - y);
    }
    assert.ok(first !== null, order + ': the visitor arrived');
    assert.equal(fell, 0, order + ': the ground under it never moved while it stood there');
    if (order === 'digger first') assert.ok(waited && first < 0, 'it waited for the cut to land, then drove onto the cut ground');
    else assert.equal(first, 0, 'the cut was not made under where it was going to stand');
  }
  // A load is not tipped where a machine has come to stand since the side was chosen.
  const h = await founderWorld(t);
  const mule = h.design('hauler.json'), pup = h.design('starter-buggy.json');
  const hauler = make('mule', h.founder, mule, { pos: [-60, 0], program: [{ kind: 'dump', pos: [0, 0], radius_m: 6 }] });
  hauler.state.soil = [0, 3];
  h.add(hauler, make('pup', h.founder, pup, { pos: [0, 30] }));
  await h.at(EPOCH + 2000);
  // While the hauler is on its way, something parks on the centre of the pile-to-be.
  h.world.admin.command('pup', { kind: 'go_to', pos: [-0.2, 0.1] });
  await h.at(EPOCH + 400000);
  const pupAt = h.world.get('pup').state.pos;
  assert.ok(Math.hypot(pupAt[0] + 0.2, pupAt[1] - 0.1) < 0.01);
  // The hauler looked again when it got there: nothing was tipped, and it says why it stopped.
  for (let x = -2; x <= 2; x += 0.5) for (let z = -2; z <= 2; z += 0.5) assert.equal(at(h, x, z)[0], 0, 'nothing was tipped on it');
  assert.equal(h.status('mule'), 'stopped/dump_full');
  assert.equal(h.world.get('mule').state.load_m3, 3);
});

test('a stockpile hauler waits outside a pending bite before driving to the feed', async (t) => {
  const h = await founderWorld(t), mule = h.design('hauler.json');
  const { radius_m } = machineModel(mule.stats, JSON.parse(mule.json));
  const port = [-radius_m - 1.5, 0], waiting = [-12.5, 0];
  const tipper = make('tipper', h.founder, mule, { pos: [port[0] - radius_m - 1.3, 0] });
  const hauler = make('hauler', h.founder, mule, { pos: waiting });
  tipper.state.soil = [0, 1.2];
  hauler.state.soil = [0, 0.1];
  h.add(tipper, hauler);
  h.world.admin.command('tipper', { kind: 'dump', pos: port });
  await h.at(EPOCH + 1);
  const bite = h.world.get('tipper').thing.current;
  assert.equal(bite.kind, 'dump');
  h.world.admin.command('hauler', { kind: 'stockpile',
    polygon: [[0, -10], [20, -10], [20, 10], [0, 10]], height_m: 6, feed: [0, 0] });
  await h.at(bite.t1 - 1);
  assert.equal(h.status('hauler'), 'waiting/reserved');
  assert.deepEqual(h.world.get('hauler').state.pos, waiting);
  await h.at(bite.t1 + 1);
  assert.ok(at(h, ...port)[0] > 0);
});

test('a crew shares a face: four Badgers dig nearly four times what one does and hardly wait', { timeout: 240000 }, async (t) => {
  const run = async (crew) => {
    const h = await founderWorld(t);
    const badger = h.design('excavator.json');
    const program = forever([{ kind: 'dig', from: [-10, -10], to: [10, 10], depth_m: 2, on_full: 'next' },
      { kind: 'stockpile', polygon: [[-45, 30], [-45, -30], [-95, -30], [-95, 30]], height_m: 6 }], 0.05);
    const ids = Array.from({ length: crew }, (_, i) => 'd' + i);
    h.add(ids.map((id, i) => make(id, h.founder, badger, { pos: [-22 - 6 * (i % 3), -24 + 7 * i], program })));
    const load = new Map();
    let dug = 0;
    const seen = await watch(h, ids, 0.4 * HOUR, 5000, (id, now) => {
      if (now.state.load_m3 > (load.get(id) ?? 0)) dug += now.state.load_m3 - (load.get(id) ?? 0);
      load.set(id, now.state.load_m3);
      assert.notEqual(now.thing.status, 'stopped', id + ' stopped with ' + now.thing.reason);
    });
    const balance = soilBalance(h);
    assert.ok(Math.abs(balance.sum) < 1e-9, 'soil is conserved with ' + crew);
    return { rate: dug / 0.4, reserved: share(seen, 'waiting:reserved') };
  };
  const one = await run(1), four = await run(4);
  t.diagnostic(`one Badger ${one.rate.toFixed(0)} m³/h; four ${four.rate.toFixed(0)} m³/h, waiting on each other ${(100 * four.reserved).toFixed(0)}% of the time`);
  assert.ok(four.rate > 3.4 * one.rate, `four dig ${four.rate} against ${one.rate}`);
  assert.ok(four.reserved < 0.1, 'reserved ' + four.reserved);
});

test('a stockpile is an engineered heap: lifts under a stacker, inside its footprint, at repose, hundreds of cubic metres', { timeout: 300000 }, async (t) => {
  const h = await founderWorld(t);
  const badger = h.design('excavator.json');
  // A footprint 24 m by 20 m and a 4 m limit: small enough to fill in a test.
  const polygon = [[30, -10], [30, 10], [54, 10], [54, -10]];
  const heap = { kind: 'stockpile', polygon, height_m: 4, on: { dump_full: [{ kind: 'dump', pos: [10, 40], radius_m: 20 }] } };
  const ids = Array.from({ length: 8 }, (_, i) => 'd' + i);
  h.add(ids.map((id, i) => make(id, h.founder, badger, { pos: [-30 - 5 * (i % 2), -30 + 8 * i],
    program: forever([{ kind: 'dig', from: [i < 4 ? -22 : -22, i < 4 ? -22 : 2], to: [i < 4 ? -2 : -2, i < 4 ? -2 : 22], depth_m: 2, on_full: 'next' }, heap], 0.05) })));
  let spilled = false;
  await watch(h, ids, 2.2 * HOUR, 20000, () => { spilled ||= at(h, 10, 40)[0] > 0.05; });
  assert.ok(spilled, 'the heap filled and the crew went on to the fallback pile');
  // What the heap holds, where, and how it stands.
  const scan = h.world.scan('jezero', [42, 0], 41, 1).cells;
  let volume = 0, top = 0, outside = 0, steep = 0;
  scan.forEach(([y, material], i) => {
    const x = 22 + (i % 41), z = -20 + Math.floor(i / 41);
    volume += Math.max(0, y);
    top = Math.max(top, y);
    if (y > 0.02) assert.equal(material, 'loose');
    if (y > 0.02 && (x < 30 || x > 54 || z < -10 || z > 10)) outside++;
    if (i % 41) steep = Math.max(steep, Math.abs(y - scan[i - 1][0]));
  });
  t.diagnostic(`heap in a 24 x 20 m footprint with a 4 m limit: ${volume.toFixed(0)} m³, top ${top.toFixed(2)} m`);
  assert.ok(volume > 450, 'the heap holds ' + volume + ' m³');
  assert.ok(top <= 4.01 && top > 3.5, 'top at ' + top);
  assert.equal(outside, 0, 'nothing lies outside the footprint');
  assert.ok(steep <= Math.tan(34 * Math.PI / 180) + 0.02, 'steepest flank ' + steep);
  assert.ok(Math.abs(soilBalance(h).sum) < 1e-9);
});

test('a feed bin uses up what it is given at its plant’s rate, in closed form', { timeout: 120000 }, async (t) => {
  // The bin takes 3,000 kg an hour: 2 m³.
  const h = await founderWorld(t, { feeds: new Map([['jezero', new Map([['bin', 3000]])]]) });
  const badger = h.design('excavator.json'), plant = h.design('regolith-plant.json');
  h.add(make('bin', h.founder, plant, { kind: 'placement', pos: [40, -40] }),
    make('feeder', h.founder, badger, { pos: [20, -30], program: forever([
      { kind: 'dig', from: [0, -40], to: [10, -30], depth_m: 0.5, on_full: 'next' }, { kind: 'go_to', pos: [29, -40] },
      { kind: 'transfer', to: 'bin', seconds: 600, on: { no_receiver: [{ kind: 'wait', seconds: 600 }] } }]) }));
  let most = 0;
  for (let n = 0; n < 360; n++) {
    await h.at(h.time + 60000);
    most = Math.max(most, h.world.get('bin').state.load_m3);
  }
  const bin = h.world.get('bin'), capacity = plant.stats.perf.hopper_m3;
  assert.ok(most <= capacity + 1e-9 && most > capacity * 0.9, 'the bin fills to its hopper and no further: ' + most);
  // Six hours at 2 m³ an hour, less the first minutes before it was first filled.
  assert.ok(bin.state.fed_m3 > 11 && bin.state.fed_m3 <= 12 + 1e-9, 'fed ' + bin.state.fed_m3);
  assert.ok(Math.abs(bin.state.feed_m3_per_h - 2) < 1e-9);
  // Between two looks nothing happens on the server, and the level is still right.
  const before = h.world.get('bin').state, seq = JSON.parse(h.world.snapshot('jezero', true, '', [40, -40], 32)).seq;
  h.world.admin.stop('feeder');
  const stopped = JSON.parse(h.world.snapshot('jezero', true, '', [40, -40], 32)).seq;
  await h.at(h.time + 30 * 60000);
  const after = h.world.get('bin').state;
  assert.ok(Math.abs(before.load_m3 - after.load_m3 - 1) < 0.2 && Math.abs(after.fed_m3 - before.fed_m3 - (before.load_m3 - after.load_m3)) < 1e-9, 'half an hour uses a cubic metre');
  assert.ok(stopped > seq && JSON.parse(h.world.snapshot('jezero', true, '', [40, -40], 32)).seq === stopped, 'with no event stored for it');
  // What the bin has used is the only soil that has left the world.
  const balance = soilBalance(h);
  assert.ok(balance.fed > 10 && Math.abs(balance.sum) < 0.6 && balance.sum <= 1e-9, 'ground + hoppers + fed = ' + balance.sum + ' (the bin’s use since its last filling is still counted in its hopper)');
});

const bumpy = () => testTerrain({ height: (x, z) => 0.03 * x + 0.01 * z + 0.25 * Math.sin(x / 5) * Math.cos(z / 7), version: 'bumpy' });

test('tipped soil leaves its embodied cost and the trip’s draw on the parcel', async (t) => {
  const h = await harness(t, { withMeter: true });
  const ann = h.player('Ann'), bob = h.player('Bob'), digger = h.design('starter-digger.json');
  const plot = h.plot(ann, [0, 0]);
  const loaded = make('loaded', ann, digger, { pos: [-14, 0] });
  loaded.soil_mJ = 1007;
  loaded.state.soil = [0, 0.125];
  h.add(loaded);
  h.world.command(ann, 'loaded', { kind: 'dump', pos: [0, 0], radius_m: 6 });
  await h.until(() => h.status('loaded').startsWith('stopped'), 180000, 500);
  const { thing, state } = h.world.get('loaded');
  assert.equal(h.status('loaded'), 'stopped/done');
  assert.equal(state.load_m3, 0);
  assert.equal(thing.soil_mJ, 0);
  assert.ok(metered(h, 'loaded', 'dump') > 0);
  const cost = 1007 + metered(h, 'loaded') - thing.pending_mJ;
  assert.equal(metered(h, plot.id, 'groundwork'), cost);
  h.world.setParcelOwner(plot.id, bob, h.time);
  h.close();
  await h.open();
  assert.equal(metered(h, plot.id, 'groundwork'), cost);
});

const gradeProgram = (strip) => forever([{ kind: 'grade', ...strip, tolerance_m: 0.05,
  on: { full: [{ kind: 'dump', pos: [45, 25], radius_m: 10 }], no_soil: [{ kind: 'dig', from: [-30, 12], to: [-14, 26], depth_m: 1, on_full: 'next' }] } }]);

test('a strip is graded to a profile within its tolerance, balanced cut and fill, and then drives as a road', { timeout: 240000 }, async (t) => {
  const h = await founderWorld(t, { provider: bumpy(), withMeter: true });
  const badger = h.design('excavator.json'), mule = h.design('hauler.json');
  const strip = { from: [0, 0], to: [40, 0], width_m: 8 };
  // Before: how long a Mule takes along the line, and what it costs.
  const trip = async (id) => {
    h.add(make(id, h.founder, mule, { pos: [1, 0] }));
    const start = h.time;
    h.world.admin.command(id, { kind: 'go_to', pos: [39, 0] });
    let took = null;
    for (let n = 0; n < 200 && took === null; n++) {
      await h.at(h.time + 1000);
      const now = h.world.get(id);
      if (now.thing.status === 'stopped') took = { reason: now.thing.reason, s: (h.time - start) / 1000, Wh: mule.stats.perf.battery_Wh - now.state.battery_Wh };
    }
    return took;
  };
  const before = await trip('before');
  // A machine left standing on the strip would be in the grader's way (it would stop with `dig_blocked`).
  h.world.admin.command('before', { kind: 'go_to', pos: [39, 30] });
  h.add(make('g', h.founder, badger, { pos: [-8, 0], program: gradeProgram(strip) }));
  const seen = await watch(h, ['g'], 4 * HOUR, 20000);
  assert.equal(h.status('g'), 'stopped/at_grade', 'after ' + (h.time - EPOCH) / HOUR + ' h: ' + JSON.stringify([...seen.get('g')]));
  assert.ok(seen.get('g').has('grade'), 'grading is its own activity');
  const grading = metered(h, 'g', 'grade');
  assert.ok(grading > 0 && metered(h, 'area-jezero-test', 'groundwork') >= grading);
  // The profile is the least-squares line through the site's own ground along the centre: about 3% up, as the plane under the bumps is.
  const ground = bumpy().heightAt;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let k = 0; k <= 40; k++) { sx += k; sy += ground(k, 0); sxx += k * k; sxy += k * ground(k, 0); }
  const slope = (41 * sxy - sx * sy) / (41 * sxx - sx * sx), h0 = (sy - slope * sx) / 41;
  assert.ok(Math.abs(slope - 0.03) < 0.006, 'grade ' + slope);
  let graded = 0, nodes = 0, worst = 0;
  for (let x = 1; x <= 39; x += 0.5) for (let z = -3.5; z <= 3.5; z += 0.5) {
    const [y, material] = at(h, x, z), target = h0 + slope * x;
    nodes++;
    graded += material === 'graded';
    if (Math.abs(z) <= 2.5) worst = Math.max(worst, Math.abs(y - target));
  }
  t.diagnostic(`graded ${graded} of ${nodes} sampled nodes; worst error in the middle lanes ${(worst * 100).toFixed(1)} cm; ${((h.time - EPOCH) / 60000).toFixed(0)} min`);
  assert.ok(worst <= 0.05 + 1e-3, 'worst error ' + worst);
  assert.ok(graded / nodes > 0.88, 'graded share ' + graded / nodes);
  // After: the same trip is quicker and cheaper, because graded ground is road.
  const after = await trip('after');
  assert.equal(before.reason, 'done');
  assert.equal(after.reason, 'done');
  assert.ok(after.s < 0.6 * before.s && after.Wh < 0.6 * before.Wh, `${after.s} s and ${after.Wh} Wh against ${before.s} s and ${before.Wh} Wh`);
  assert.ok(Math.abs(soilBalance(h).sum) < 1e-9, 'cut, fill, borrow and spoil add up');
});

test('a pad is sintered at the table’s energy for its mass, settles, and counts as road', { timeout: 240000 }, async (t) => {
  const h = await founderWorld(t, { withMeter: true });
  const mule = h.design('hauler.json'), bank = h.design('battery-bank.json');
  const pad = { from: [0, 60], to: [1.5, 60], width_m: 3, thickness_m: 0.05 };
  h.add(make('power', h.founder, bank, { kind: 'placement', pos: [-12, 60] }),
    make('paver', h.founder, mule, { pos: [-6, 64], program: forever([{ kind: 'sinter', ...pad, on: { no_charge: [{ kind: 'charge', source: 'power', to_fraction: 0.95 }] } }]) }));
  // Every event says what its machine spent since the one before.
  let spent = 0;
  const event = h.store.stage.event.bind(h.store.stage);
  h.store.stage.event = (site, time, view, id) => {
    if (id === 'paver' && view.energy?.spent_J) spent += view.energy.spent_J / 3600;
    return event(site, time, view, id);
  };
  const seen = await watch(h, ['paver'], 40 * HOUR, 30000);
  assert.equal(h.status('paver'), 'stopped/paved', 'after ' + (h.time - EPOCH) / HOUR + ' h');
  assert.ok(seen.get('paver').has('sinter') && seen.get('paver').has('charge'));
  assert.ok(metered(h, 'paver', 'sinter') > 0);
  assert.equal(metered(h, 'area-jezero-test', 'groundwork'), metered(h, 'paver', 'sinter'));
  // Every node of the pad is slab, settled by the densification, and nothing outside it is.
  let nodes = 0;
  const settle = 0.05 * (SINTER.density / 1500 - 1);
  for (let x = 0; x <= 1.5; x += 0.25) for (let z = 58.5; z < 61.5; z += 0.25) {
    const [y, material] = at(h, x, z);
    assert.equal(material, 'paved', `at ${x},${z}`);
    assert.ok(Math.abs(y + settle) < 1e-9);
    nodes++;
  }
  assert.equal(at(h, -1, 60)[1], 'regolith');
  assert.equal(at(h, 1, 62)[1], 'regolith');
  // The energy is the slab's mass at 3.6 MJ a kilogram; the rest of what the battery gave went on driving.
  const mass = nodes * 0.0625 * 0.05 * SINTER.density, need = mass * SINTER.J_per_kg / 3.6e6;
  t.diagnostic(`${nodes} nodes, ${mass.toFixed(0)} kg of slab, ${need.toFixed(0)} kWh to sinter; the paver spent ${(spent / 1000).toFixed(0)} kWh in ${((h.time - EPOCH) / HOUR).toFixed(1)} h`);
  assert.ok(spent / 1000 >= need - 1e-6 && spent / 1000 < need * 1.1, `spent ${spent / 1000} kWh for ${need}`);
  const balance = soilBalance(h);
  assert.ok(Math.abs(balance.settled - nodes * 0.0625 * settle) < 1e-9 && Math.abs(balance.sum) < 1e-9, 'the soil that went is in the slab');
});

test('dig, load, haul over a road, heap: the hauler leaves full and never drives a wasted trip', { timeout: 300000 }, async (t) => {
  // A 300 m road, already graded (the site's own material map says so), from the quarry to the stockpile.
  const road = { rect: [0, -4, 300, 4], material: 'graded' };
  const h = await founderWorld(t, { provider: testTerrain({ slope: [0.01, 0], patches: [road] }) });
  const badger = h.design('excavator.json'), mule = h.design('hauler.json');
  const capacity = mule.stats.perf.hopper_m3;
  const digger = (i) => forever([
    { kind: 'dig', from: [-40, -30 + 26 * i], to: [-20, -10 + 26 * i], depth_m: 1.5, on_full: 'next' }, { kind: 'go_to', pos: [-12, -3 + 6 * i] },
    { kind: 'transfer', to: 'mule' + i, seconds: 900, on: { no_receiver: [{ kind: 'wait', seconds: 30 }] } }], 0.05);
  const hauler = (i) => forever([
    { kind: 'go_to', pos: [-6, -3 + 6 * i] }, { kind: 'load', seconds: 3600 },
    // With nothing in the hopper there is nothing to haul: stay at the loading point.
    { kind: 'if', condition: { kind: 'hopper_empty' }, then: [{ kind: 'wait', seconds: 60 }], else: [
      { kind: 'go_to', pos: [4, 0] }, { kind: 'go_to', pos: [296, 0] },
      { kind: 'stockpile', polygon: [[310, -25], [310, 25], [360, 25], [360, -25]], height_m: 6 },
      { kind: 'go_to', pos: [296, 0] }, { kind: 'go_to', pos: [4, 0] }] }], 0.05);
  h.add(make('badger0', h.founder, badger, { pos: [-14, -10], program: digger(0) }), make('badger1', h.founder, badger, { pos: [-14, 10], program: digger(1) }),
    make('mule0', h.founder, mule, { pos: [-6, -3], program: hauler(0) }), make('mule1', h.founder, mule, { pos: [-6, 3], program: hauler(1) }));
  const trips = [], out = new Map();
  let lastX = new Map(), emptyAway = 0, samples = 0;
  const seen = await watch(h, ['badger0', 'badger1', 'mule0', 'mule1'], 3 * HOUR, 5000, (id, now) => {
    if (!id.startsWith('mule')) return;
    const x = now.state.pos[0], was = lastX.get(id) ?? x;
    // A trip starts when the hauler passes the 50 m mark outbound; note what it carries.
    if (was < 50 && x >= 50) trips.push(now.state.load_m3);
    if (was < 150 && x >= 150) out.set(id, now.state.load_m3);
    lastX.set(id, x);
    samples++;
    // Outbound and empty would be a wasted trip.
    if (now.state.activity === 'drive' && x > was + 0.5 && now.state.load_m3 < 0.5) emptyAway++;
  });
  assert.ok(trips.length >= 4, 'trips ' + trips.length);
  t.diagnostic(`${trips.length} loads hauled 300 m in 3 h: ${trips.map((v) => v.toFixed(1)).join(', ')} m³ of ${capacity.toFixed(1)}; haulers ${JSON.stringify(Object.fromEntries([...seen.get('mule0')].map(([k, n]) => [k, n])))}`);
  assert.ok(trips.every((load) => load > 0.9 * capacity), 'every load is a full one: ' + trips.map((v) => v.toFixed(1)));
  assert.equal(emptyAway, 0, 'no hauler drove away empty');
  for (const id of ['badger0', 'badger1', 'mule0', 'mule1']) assert.ok(!h.status(id).startsWith('stopped'), id + ' ' + h.status(id));
  assert.ok(at(h, 335, 0)[0] > 0.5, 'the heap is growing');
  assert.ok(Math.abs(soilBalance(h).sum) < 1e-9);
});

// ---- The same world however time is stepped ---------------------------------
const END = EPOCH + 1500000;
function works(h) {
  const founder = h.founder;
  const badger = h.design('excavator.json'), mule = h.design('hauler.json'), sprout = h.design('starter-digger.json'), plant = h.design('regolith-plant.json');
  const bank = h.design('battery-bank.json');
  const heap = { kind: 'stockpile', polygon: [[60, -20], [60, 20], [90, 20], [90, -20]], height_m: 5 };
  const crew = forever([{ kind: 'dig', from: [-12, -10], to: [8, 10], depth_m: 1.2, on_full: 'next' }, heap], 0.05);
  const paver = make('paver', founder, mule, { pos: [20, 64], battery_Wh: mule.stats.perf.battery_Wh * 0.2,
    program: forever([{ kind: 'sinter', from: [26, 60], to: [29, 60], width_m: 3, thickness_m: 0.03, on: { no_charge: [{ kind: 'charge', source: 'power', to_fraction: 0.5 }] } }]) });
  h.add(make('power', founder, bank, { kind: 'placement', pos: [14, 60] }), make('bin', founder, plant, { kind: 'placement', pos: [40, -50] }),
    make('c0', founder, badger, { pos: [-28, -8], program: crew }), make('c1', founder, badger, { pos: [-28, 0], program: crew }), make('c2', founder, sprout, { pos: [-28, 8], program: crew }),
    make('grader', founder, badger, { pos: [-8, 40], program: gradeProgram({ from: [0, 40], to: [30, 40], width_m: 5 }) }),
    make('digger', founder, badger, { pos: [14, -38], program: forever([{ kind: 'dig', from: [0, -44], to: [10, -34], depth_m: 0.6, on_full: 'next' }, { kind: 'go_to', pos: [20, -30] },
      { kind: 'transfer', to: 'hauler', seconds: 120, on: { no_receiver: [{ kind: 'dump', pos: [10, -60], radius_m: 6 }] } }], 0.05) }),
    make('feeder', founder, sprout, { pos: [30, -62], program: forever([{ kind: 'dig', from: [20, -66], to: [26, -60], depth_m: 0.3, on_full: 'next' }, { kind: 'go_to', pos: [31, -50] },
      { kind: 'transfer', to: 'bin', seconds: 60, on: { no_receiver: [{ kind: 'wait', seconds: 20 }] } }], 0.05) }),
    make('hauler', founder, mule, { pos: [26, -30], program: forever([{ kind: 'go_to', pos: [26, -30] }, { kind: 'load', seconds: 300 }, { kind: 'if', condition: { kind: 'hopper_empty' }, then: [{ kind: 'wait', seconds: 30 }], else: [heap] }], 0.05) }),
    paver);
}

test('founder machines dig, haul, grade and sinter on sloping ground to the same events, things and ground however time is stepped', { timeout: 300000 }, async (t) => {
  const run = async (stepper) => {
    const kinds = new Set();
    const h = await founderWorld(t, { provider: bumpy(), feeds: new Map([['jezero', new Map([['bin', 6000]])]]) });
    const event = h.store.stage.event.bind(h.store.stage);
    h.store.stage.event = (site, time, view, id) => {
      for (const row of view.things) for (const s of row.plan ?? []) for (const part of s.kind === 'cycle' ? s.segments : [s]) kinds.add(part.kind + (part.bite ? ':' + part.bite.kind : ''));
      return event(site, time, view, id);
    };
    works(h);
    await stepper(h);
    const balance = soilBalance(h);
    return { dir: h.dir, kinds, balance };
  };
  const reference = await run((h) => h.at(END));
  for (const kind of ['drive', 'dig:dig', 'dump:dump', 'grade:grade', 'sinter', 'sinter:pave', 'transfer', 'load', 'charge', 'waiting']) {
    assert.ok(reference.kinds.has(kind), 'the scenario exercises ' + kind + ': ' + [...reference.kinds]);
  }
  assert.ok(Math.abs(reference.balance.sum) < 1e-9 && reference.balance.settled > 0 && reference.balance.fed > 0,
    'ground + hoppers + slab settlement + bin feed = ' + reference.balance.sum + ': ' + JSON.stringify(reference.balance));
  const expected = digest(reference.dir);
  let seed = 4242;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const variants = {
    '5 s steps': async (h) => { for (let time = EPOCH; time < END; time += 5000) await h.at(time); await h.at(END); },
    'random steps': async (h) => { let time = EPOCH; while (time < END) await h.at(time = Math.min(END, time + 1 + Math.floor(rnd() * 9000))); },
    'random steps with restarts': async (h) => {
      let time = EPOCH;
      while (time < END) {
        await h.at(time = Math.min(END, time + 1 + Math.floor(rnd() * 60000)));
        h.close();
        await h.open();
      }
    },
    'reads between steps': async (h) => {
      for (let time = EPOCH; time < END; time += 7000) {
        await h.at(time);
        h.world.snapshot('jezero', false, '', [0, 0], 128);
        h.world.scan('jezero', [0, 0], 21, 2);
        h.world.tiles('jezero', [0, 0], 3);
        h.world.near('jezero', [0, 0], 64);
      }
      await h.at(END);
    },
  };
  for (const [name, stepper] of Object.entries(variants)) {
    const other = await run(stepper);
    sameDigest(expected, digest(other.dir), name);
    assert.ok(Math.abs(other.balance.sum) < 1e-9, name + ': conservation');
  }
});

test('with legacy claims enabled, a claim’s lapse is a job in time order: the same whether time is stepped finely, in one jump, or across a restart', { timeout: 120000 }, async (t) => {
  const SOL = 88775244, MIN = 60000;
  const run = async ({ fine, restart }) => {
    const h = await harness(t, { land: { ...LAND, claims_per_ship: 2 } });
    const ann = h.player('ann'), sprout = h.design('starter-digger.json');
    h.plot(ann, [0, 0]);
    h.world.land.claim(ann, 'jezero', { from: [200, 0], to: [230, 30] });
    h.add(make('s', ann, sprout, { pos: [205, 15] }));
    await h.at(h.time + 50 * MIN);
    h.world.command(ann, 's', { kind: 'dig', from: [210, 10], to: [212, 12], depth_m: 0.05 });
    await h.at(h.time + 10 * MIN);
    const worked = h.world.land.mine(ann).parcels.find((p) => p.kind === 'claim').worked;
    assert.ok(worked > EPOCH + 50 * MIN, 'the cut counted from when it landed');
    if (restart) { h.close(); await h.open(); }
    // Come back twenty minutes before the claim would lapse and dig again.
    const back = worked + 7 * SOL - 20 * MIN, span = Math.round((back - h.time) / 1000), hours = Math.floor(span / 3600);
    h.world.program(ann, 's', [{ kind: 'repeat', times: hours, steps: [{ kind: 'wait', seconds: 3600 }] }, { kind: 'wait', seconds: Math.max(1, span - hours * 3600) },
      { kind: 'dig', from: [214, 10], to: [216, 12], depth_m: 0.05 }]);
    if (fine) { await h.at(back - 5 * MIN); for (let time = back - 5 * MIN; time < back + 40 * MIN; time += 1000) await h.at(time); } else await h.at(back + 40 * MIN);
    const claim = h.world.land.mine(ann).parcels.find((p) => p.kind === 'claim');
    const result = { held: Boolean(claim), worked: claim?.worked, digger: h.status('s') };
    // And left alone, it lapses exactly seven sols after that last cut, however we get there.
    if (fine) await h.at(result.worked + 7 * SOL - 1);
    else { h.close(); await h.open(result.worked + 7 * SOL - 1); await h.at(result.worked + 7 * SOL - 1); }
    result.beforeLapse = h.world.land.mine(ann).parcels.some((p) => p.kind === 'claim');
    await h.at(result.worked + 7 * SOL);
    result.afterLapse = h.world.land.mine(ann).parcels.some((p) => p.kind === 'claim');
    h.close();
    return { ...result, parcels: digest(h.dir).parcels };
  };
  const a = await run({ fine: true }), b = await run({ fine: false }), c = await run({ fine: true, restart: true });
  assert.deepEqual(a, { ...a, held: true, digger: 'stopped/done', beforeLapse: true, afterLapse: false });
  assert.deepEqual(b, a, 'one step over the lapse');
  assert.deepEqual(c, a, 'a restart, then fine steps');
});

test('FOUNDER’s machines come from the site layout with their programs, keep their progress, and the lead can change a program', { timeout: 120000 }, async (t) => {
  const dir = await temp(t, 'adf-layout-');
  const content = path.join(dir, 'content');
  await mkdir(content);
  for (const file of ['excavator.json', 'hauler.json']) await copyFile(path.join(root, 'content/season0', file), path.join(content, file));
  const quarry = forever([{ kind: 'dig', from: [0, 0], to: [10, 10], depth_m: 0.5, on_full: 'next' }, { kind: 'dump', pos: [30, 5], radius_m: 8 }], 0.05);
  const layout = (machines) => writeFile(path.join(content, 'site-jezero.json'), JSON.stringify({ placements: [], machines }));
  await layout([{ key: 'badger-1', file: 'excavator.json', pos: [-12, 5], name: 'Badger 1', program: quarry },
    { key: 'mule-1', file: 'hauler.json', pos: [-20, 20], name: 'Mule 1' }]);
  await writeFile(path.join(content, 'site-korolev.json'), JSON.stringify({ placements: [] }));
  const data = path.join(dir, 'data');
  await mkdir(data);
  // Opened the way the server does: the layout seeds the world.
  const { openStore } = await import('../storage.js');
  const { makeWorld } = await import('../world.js');
  let time = EPOCH, store, world;
  const open = async () => {
    store = openStore(data, 7);
    world = await makeWorld(store, new Map([['jezero', testTerrain()], ['korolev', testTerrain()]]), { mode: 'founder', auto: false, now: () => time, seeds: seedSeason0(store, content), areas: exhibit(), feeds: new Map() });
  };
  const close = () => { world.close(); store.close(); };
  const step = async (to) => { time = to; while (world.runTurn()) await new Promise((resolve) => setImmediate(resolve)); };
  t.after(() => { try { close(); } catch { /* already closed */ } });
  await open();
  await step(EPOCH + 600000);
  const badger = world.get('season0-jezero-machine-badger-1'), mule = world.get('season0-jezero-machine-mule-1');
  assert.equal(badger.thing.owner.name, 'FOUNDER');
  assert.equal(badger.thing.status, 'running');
  assert.equal(mule.thing.status, 'idle', 'a machine listed without a program stands idle');
  const listed = world.admin.machines('jezero');
  assert.deepEqual(listed.machines.map((m) => m.thing.id), ['season0-jezero-machine-badger-1', 'season0-jezero-machine-mule-1']);
  assert.deepEqual(listed.machines[0].program, quarry, 'the lead reads the program a machine is running');
  // A restart with the same layout changes nothing: same place, same program, no fresh start.
  const events = store.stage.sequence('jezero'), pos = badger.state.pos;
  close();
  await open();
  assert.equal(store.stage.sequence('jezero'), events);
  assert.notDeepEqual(world.get('season0-jezero-machine-badger-1').state.pos, [-12, 5]);
  assert.deepEqual(world.get('season0-jezero-machine-badger-1').state.pos, pos);
  // The lead gives the Mule a program and changes the Badger's. Both survive a restart with the old layout.
  const shuttle = forever([{ kind: 'go_to', pos: [-20, 60] }, { kind: 'go_to', pos: [-20, 20] }]);
  const deeper = forever([{ kind: 'dig', from: [0, 0], to: [10, 10], depth_m: 1, on_full: 'next' }, { kind: 'dump', pos: [30, 5], radius_m: 8 }], 0.05);
  world.admin.program('season0-jezero-machine-mule-1', shuttle);
  world.admin.program('season0-jezero-machine-badger-1', deeper);
  await step(time + 60000);
  close();
  await open();
  await step(time + 60000);
  assert.deepEqual(world.admin.machines('jezero').machines.map((m) => m.program), [deeper, shuttle]);
  assert.equal(world.get('season0-jezero-machine-mule-1').thing.status, 'running');
  // When the layout's own program for a machine changes, the layout wins for that machine; a machine it drops goes.
  close();
  const wider = forever([{ kind: 'dig', from: [0, 0], to: [14, 10], depth_m: 0.5, on_full: 'next' }, { kind: 'dump', pos: [30, 5], radius_m: 8 }], 0.05);
  await layout([{ key: 'badger-1', file: 'excavator.json', pos: [-12, 5], name: 'Badger 1', program: wider }]);
  await open();
  await step(time + 120000);
  const left = world.admin.machines('jezero').machines;
  assert.deepEqual(left.map((m) => m.thing.id), ['season0-jezero-machine-badger-1'], 'the Mule the layout no longer lists is gone');
  assert.deepEqual(left[0].program, wider);
  // Nobody but FOUNDER is ever anything here.
  const player = store.createPlayer('visitor', 'hash-visitor');
  for (const attempt of [() => world.command(player, left[0].thing.id, { kind: 'go_to', pos: [0, 0] }), () => world.program(player, left[0].thing.id, shuttle),
    () => world.stop(player, left[0].thing.id), () => world.land.claim(player, 'jezero', { from: [0, 0], to: [10, 10] }), () => world.land.grant(player, 'jezero', { pos: [0, 0] }),
    () => world.place(player, 'jezero', { plot: { pos: [300, 300] } }), () => world.list(player), () => world.land.mine(player)]) {
    assert.throws(attempt, { message: 'founder_only', status: 403 });
  }
  close();
});
