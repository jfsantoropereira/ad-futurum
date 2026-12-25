// Land, by construction: who may do what where, and what no other owner can do to you.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createGround } from '../../shared/ground.js';
import { machineModel } from '../../shared/sim/model.js';
import { drive, mayStand, powerVisit, protectedIn, radiusOf, segment } from '../world-actions.js';
import { Land, LAND, parseAreas, segmentMeetsRect } from '../world-land.js';
import { Reach } from '../world-reach.js';
import { Space } from '../world-space.js';
import { EPOCH, flat, forever, harness, make } from './world-fixture.js';

const areas = () => new Map([['jezero', parseAreas(JSON.parse(
  readFileSync(new URL('./fixtures/land/site-areas.json', import.meta.url), 'utf8')).areas, 'jezero')], ['korolev', []]]);
const inside = (rect, [x, z]) => x > rect[0] && x < rect[2] && z > rect[1] && z < rect[3];
// A cut small enough for one hopper.
const dig = (from, to, more = {}) => ({ kind: 'dig', from, to: [from[0] + Math.min(2, to[0] - from[0]), from[1] + Math.min(1, to[1] - from[1])], depth_m: 0.1, ...more });
const quarry = (from, to, depth_m, pile) => forever([{ kind: 'dig', from, to, depth_m, on_full: 'next' }, { kind: 'dump', pos: pile, radius_m: 10 }]);
const code = (fn) => { try { fn(); } catch (error) { return error.message; } return null; };

test('players work their own plots and FOUNDER works only inside exhibit areas', async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), bob = h.player('bob'), sprout = h.design('starter-digger.json');
  h.plot(ann, [0, 0], 60);
  h.plot(bob, [200, 0], 60);
  h.add(
    make('own', ann, sprout, { pos: [-10, 0], program: [dig([0, -2], [4, 2]), { kind: 'dump', pos: [15, 15] }] }),
    make('open', ann, sprout, { pos: [40, 0], program: [dig([60, -2], [64, 2])] }),
    make('theirs', ann, sprout, { pos: [160, 0], program: [dig([200, -2], [204, 2])] }),
    make('edge', ann, sprout, { pos: [10, 20], program: [dig([27.5, 20], [29.5, 21])] }),
    make('spill', ann, sprout, { pos: [-20, -20], program: [dig([-20, -24], [-16, -20]), { kind: 'dump', pos: [-60, -60] }] }),
    make('f-open', h.founder, sprout, { pos: [80, 80], program: [dig([90, 78], [94, 82]), { kind: 'dump', pos: [110, 90] }] }),
    make('f-theirs', h.founder, sprout, { pos: [190, 40], program: [dig([200, 10], [204, 14])] }),
  );
  await h.until(() => ['own', 'open', 'theirs', 'edge', 'spill', 'f-open', 'f-theirs'].every((id) => h.world.get(id).thing.status === 'stopped'), 3600000);
  assert.equal(h.status('own'), 'stopped/done');
  assert.equal(h.status('open'), 'stopped/no_rights', 'open ground is not a player’s to dig');
  assert.equal(h.status('theirs'), 'stopped/no_rights');
  // A cut slumps the ground round it. That reach has to stay inside the boundary too.
  assert.equal(h.status('edge'), 'stopped/no_rights', 'a cut may not slump ground beyond the boundary');
  assert.equal(h.status('spill'), 'stopped/no_rights', 'a pile outside the plot is refused');
  assert.ok(h.world.get('spill').state.load_m3 > 0, 'the soil stays in the hopper');
  assert.equal(h.status('f-open'), 'stopped/no_rights', 'FOUNDER may not work open ground');
  assert.equal(h.status('f-theirs'), 'stopped/no_rights', 'FOUNDER may not work a player’s plot');
  const cells = (pos) => h.world.scan('jezero', pos, 17, 0.25).cells.map(([y]) => y);
  assert.ok(cells([1, -1.5]).some((y) => y < -0.05), 'the owner’s cut happened');
  for (const pos of [[62, 0], [202, 0], [202, 12]]) assert.ok(cells(pos).every((y) => y === 0), 'no ground moved at ' + pos);
});

test('an open foreign plot allows crossing, never a stop or a target', async (t) => {
  const h = await harness(t);
  const ann = h.player('ann'), bob = h.player('bob'), mule = h.design('hauler.json');
  const plot = h.plot(ann, [0, 0]);
  h.plot(bob, [0, -220]);
  h.add(make('through', bob, mule, { pos: [-80, 0], program: [{ kind: 'go_to', pos: [80, 0] }] }),
    make('into', bob, mule, { pos: [-80, 50], program: [{ kind: 'go_to', pos: [0, 0] }] }),
    make('home', ann, mule, { pos: [-80, -50], program: [{ kind: 'go_to', pos: [0, 0] }] }));
  let entered = false;
  await h.until(() => {
    entered ||= inside(plot.rect, h.world.get('through').state.pos);
    return h.world.get('through').thing.status === 'stopped' && h.world.get('home').thing.status === 'stopped';
  }, 600000, 1000);
  assert.equal(h.status('through'), 'stopped/done');
  assert.deepEqual(h.world.get('through').state.pos, [80, 0]);
  assert.equal(entered, false, 'the route never entered the closed plot');
  assert.equal(h.status('into'), 'stopped/no_entry', 'a target inside a closed plot is refused at once');
  assert.deepEqual(h.world.get('into').state.pos, [-80, 50]);
  assert.equal(h.status('home'), 'stopped/done', 'the owner drives in');

  // Only the owner can open a parcel.
  assert.equal(code(() => h.world.land.open(bob, plot.id, true)), 'not_owner');
  assert.equal(h.world.land.open(ann, plot.id, true).parcel.open, true);
  h.world.command(bob, 'through', { kind: 'go_to', pos: [-80, 0] });
  entered = false;
  await h.until(() => {
    const { state, thing } = h.world.get('through');
    if (inside(plot.rect, state.pos) && !entered) {
      entered = true;
      assert.equal(state.activity, 'drive');
      assert.equal(code(() => h.world.stop(bob, 'through')), 'no_entry');
      assert.equal(code(() => h.world.land.open(ann, plot.id, false)), 'blocked');
      assert.ok(!inside(plot.rect, thing.plan.at(-1).end.pos));
    }
    return thing.status === 'stopped';
  }, 600000, 1000);
  assert.equal(entered, true, 'the route crossed the open plot');
  assert.deepEqual(h.world.get('through').state.pos, [-80, 0]);
  h.world.command(bob, 'through', { kind: 'go_to', pos: [0, 10] });
  await h.at(h.time + 1000);
  assert.equal(h.status('through'), 'stopped/no_entry');
  assert.deepEqual(h.world.get('through').state.pos, [-80, 0]);
  assert.equal(h.world.land.open(ann, plot.id, false).parcel.open, false);
});

test('legacy work claims: two a ship, a hectare each, first come first served, clear of others, FOUNDER areas, keep-outs and passages', async (t) => {
  const h = await harness(t, { areas: areas(), land: { ...LAND, claims_per_ship: 2 } });
  const ann = h.player('ann'), bob = h.player('bob'), cat = h.player('cat'), sprout = h.design('starter-digger.json');
  const bank = h.design('battery-bank.json');
  const claim = (who, from, to) => code(() => h.world.land.claim(who, 'jezero', { from, to }));
  assert.equal(claim(ann, [0, 100], [50, 150]), 'claim_limit', 'no ship landed, no claim');
  h.plot(ann, [0, 0]);
  h.plot(bob, [0, 400]);
  h.add(make('f-bank', h.founder, bank, { kind: 'placement', pos: [-200, 200] }), make('b-rover', bob, sprout, { pos: [-120, -120] }));
  assert.equal(claim(ann, [0, 100], [101, 200]), 'claim_size', 'over a hectare');
  assert.equal(claim(ann, [0, 100], [2, 200]), 'claim_size', 'under the smallest side');
  assert.equal(claim(ann, [210, -50], [240, -20]), 'founder_area');
  assert.equal(claim(ann, [-205, 195], [-190, 210]), 'keep_out', 'a placement’s keep-out');
  assert.equal(claim(ann, [-130, -130], [-110, -110]), 'occupied', 'another owner’s machine stands there');
  assert.equal(claim(ann, [-40, 300], [40, 336]), 'taken', 'inside the gap every parcel keeps to another owner’s');
  assert.equal(claim(ann, [-50, 80], [50, 180]), null);
  assert.equal(claim(bob, [40, 100], [90, 150]), 'taken', 'first come, first served');
  assert.equal(claim(bob, [55, 100], [90, 150]), 'taken', 'closer than the gap');
  assert.equal(claim(bob, [60, 100], [90, 150]), null);
  assert.equal(claim(ann, [-150, 80], [-70, 180]), null);
  assert.equal(claim(ann, [-150, -180], [-70, -100]), 'claim_limit', 'two claims for one ship');
  const land = h.world.land.near('jezero', [0, 100], 200);
  assert.equal(land.parcels.filter((p) => p.kind === 'claim').length, 3);
  assert.ok(land.parcels.every((p) => p.rect.length === 4 && typeof p.open === 'boolean' && p.owner.name));
  assert.equal(h.world.land.mine(ann).parcels.length, 3);

  // A claim is the only way to dig outside a plot.
  h.add(make('a-dig', ann, sprout, { pos: [0, 70], program: [dig([0, 100], [4, 104])] }));
  await h.until(() => h.world.get('a-dig').thing.status === 'stopped', 1200000);
  assert.equal(h.status('a-dig'), 'stopped/done');

  // It lapses after seven sols without work, and work keeps it.
  const mine = () => h.world.land.mine(ann).parcels.filter((p) => p.kind === 'claim').length;
  await h.at(EPOCH + LAND.claim_lapse_ms - 3600000);
  assert.equal(mine(), 2);
  h.world.command(ann, 'a-dig', dig([10, 100], [14, 104]));
  await h.until(() => h.world.get('a-dig').thing.status === 'stopped', 1200000);
  await h.at(EPOCH + LAND.claim_lapse_ms + 7200000);
  assert.equal(mine(), 1, 'the idle claim lapsed, the worked one did not');
  assert.equal(claim(cat, [-150, 80], [-70, 180]), 'claim_limit');
  h.plot(cat, [-400, 0]);
  assert.equal(claim(cat, [-150, 80], [-70, 180]), null, 'lapsed ground can be claimed again');
  const released = h.world.land.mine(ann).parcels.find((p) => p.kind === 'claim');
  assert.equal(code(() => h.world.land.release(bob, released.id)), 'not_owner');
  h.world.land.release(ann, released.id);
  assert.equal(mine(), 0);
  // Refused when the command arrives (C7).
  assert.equal(code(() => h.world.command(ann, 'a-dig', dig([10, 100], [14, 104]))), 'no_rights', 'rights end with the claim');
  // A program is left to the planner, which finds the same.
  h.world.program(ann, 'a-dig', [dig([10, 100], [14, 104])]);
  await h.at(h.time + 60000);
  assert.equal(h.status('a-dig'), 'stopped/no_rights', 'rights end with the claim');

  // Every row says which site it is on, in one's own list and in the land round a point.
  const dan = h.player('dan'), here = h.plot(dan, [600, 600]), there = h.world.land.grant(dan, 'korolev', { pos: [0, 0], side_m: 120 }).parcel;
  assert.deepEqual(new Map(h.world.land.mine(dan).parcels.map((p) => [p.id, p.site])), new Map([[here.id, 'jezero'], [there.id, 'korolev']]));
  for (const [site, pos] of [['jezero', [600, 600]], ['korolev', [0, 0]]]) {
    const { parcels } = h.world.land.near(site, pos, 500);
    assert.ok(parcels.length >= 1 && parcels.every((p) => p.site === site), site);
  }
});

test('a legacy claim cannot close a passage or wall anyone in', async (t) => {
  // Drivable ground is a 40 m corridor between two walls, with a 12 m gate through the eastern wall.
  // The walls are ice: nothing drives on it.
  const open = (x, z) => !(Math.abs(z) > 20 && Math.abs(z) < 26) && !(x > 100 && x < 106 && Math.abs(z) > 6);
  const provider = { heightAt: () => 0, materialAt: (x, z) => open(x, z) ? 'regolith' : 'ice', lat: 18, lon: 77, version: 'gate' };
  const h = await harness(t, { provider, land: { ...LAND, claims_per_ship: 2 } });
  const ann = h.player('ann'), bob = h.player('bob'), mule = h.design('hauler.json');
  h.plot(ann, [-300, 200]);
  h.plot(bob, [300, 200]);
  const claim = (from, to) => code(() => h.world.land.claim(ann, 'jezero', { from, to }));
  assert.equal(claim([96, -19], [110, 19]), 'blocks_route', 'a claim across the gate');
  assert.equal(claim([0, -19], [40, 19]), 'blocks_route', 'a claim across the corridor');
  assert.equal(claim([0, -19], [40, 0]), null, 'half the corridor leaves a way past');
  assert.equal(claim([0, 2], [40, 19]), 'blocks_route', 'and the other half would close it');
  h.add(make('b', bob, mule, { pos: [-50, 10], program: [{ kind: 'go_to', pos: [150, 0] }] }));
  await h.until(() => h.world.get('b').thing.status === 'stopped', 1200000);
  assert.equal(h.status('b'), 'stopped/done', 'the other owner still gets through');
});

test('every FOUNDER area in the layout is closed to players', async (t) => {
  assert.throws(() => parseAreas([{ id: 'x', kind: 'park', polygon: [[0, 0], [1, 0], [1, 1]] }]), /area kind/);
  assert.throws(() => parseAreas([{ id: 'x', kind: 'quarry', polygon: [[0, 0], [1, 0]] }]), /polygon/);
  const h = await harness(t, { areas: areas() });
  const ann = h.player('ann'), mule = h.design('hauler.json'), sprout = h.design('starter-digger.json');
  h.plot(ann, [0, 0]);
  const land = h.world.land.near('jezero', [350, 0], 300).parcels;
  assert.deepEqual(land.filter((p) => p.kind === 'area').map((p) => p.use).sort(), ['district', 'landing_zone', 'quarry', 'stockpile']);
  assert.ok(land.every((p) => p.kind !== 'area' || p.owner.name === 'FOUNDER' && p.polygon.length >= 3));
  h.add(make('visitor', ann, mule, { pos: [180, -30], program: [{ kind: 'go_to', pos: [230, -30] }] }),
    make('lander', ann, mule, { pos: [380, -40], program: [{ kind: 'go_to', pos: [460, -40] }] }),
    make('f-quarry', h.founder, sprout, { pos: [300, 30], program: [dig([320, 60], [324, 64])] }),
    make('a-quarry', ann, sprout, { pos: [290, 60], program: [dig([330, 60], [334, 64])] }));
  await h.until(() => ['visitor', 'lander', 'f-quarry', 'a-quarry'].every((id) => h.world.get(id).thing.status === 'stopped'), 1200000);
  assert.equal(h.status('visitor'), 'stopped/no_entry', 'a district is fenced');
  assert.equal(h.status('lander'), 'stopped/no_entry', 'the landing zone is closed');
  assert.equal(h.status('f-quarry'), 'stopped/done');
  assert.equal(h.status('a-quarry'), 'stopped/no_rights');
});

test('machines on lawful ground stay protected and never block other movers', async (t) => {
  const h = await harness(t);
  const victim = h.player('victim'), griefer = h.player('griefer');
  const mule = h.design('hauler.json'), sprout = h.design('starter-digger.json'), badger = h.design('excavator.json');
  const bank = h.design('battery-bank.json');
  const cap = sprout.stats.perf.battery_Wh;
  h.plot(victim, [0, 0], 100);
  const yard = h.plot(griefer, [300, 0], 100);
  h.world.land.open(griefer, yard.id, true);
  h.add(
    make('v-bank', victim, bank, { kind: 'placement', pos: [0, 0] }),
    make('v-idle', victim, mule, { pos: [120, 0] }),                      // parked on open ground
    make('v-low', victim, sprout, { pos: [30, 30], battery_Wh: cap * 0.2, program: [{ kind: 'charge', source: 'v-bank' }] }),
    make('v-guest', victim, mule, { pos: [300, 0] }),      // waiting on the griefer's open plot
    make('f-bank', h.founder, bank, { kind: 'placement', pos: [0, 200] }),
    make('g-dig', griefer, sprout, { pos: [140, 40] }),
    make('g-pit', griefer, badger, { pos: [270, 0], program: quarry([292, -8], [308, 8], 1, [325, 30]) }),
    make('g-leech', griefer, sprout, { pos: [10, 190], battery_Wh: cap * 0.1, program: [{ kind: 'charge', source: 'f-bank' }] }),
    make('g-thief', griefer, sprout, { pos: [60, 60], battery_Wh: cap * 0.1, program: [{ kind: 'charge', source: 'v-bank' }] }),
  );
  // A ring of flat machines round the victim's bank, and one parked on its charging approach.
  const ring = Array.from({ length: 10 }, (_, k) => make('g-flat' + k, griefer, mule,
    { pos: [130 + 7 * Math.cos(k * Math.PI / 5), 7 * Math.sin(k * Math.PI / 5)], battery_Wh: 0 }));
  h.add(ring);
  const before = h.world.get('v-idle');
  // Remote shove: a cut named on top of the victim's parked machine, again and again.
  for (let i = 0; i < 20; i++) {
    assert.equal(code(() => h.world.command(griefer, 'g-dig', dig([120, 0], [120, 0], { depth_m: 0.3 }))), 'no_rights');
    // A program is taken, and the planner stops it.
    h.world.program(griefer, 'g-dig', [dig([120, 0], [120, 0], { depth_m: 0.3 })]);
    await h.at(h.time + 2000);
  }
  assert.equal(h.status('g-dig'), 'stopped/no_rights');
  const after = h.world.get('v-idle');
  assert.deepEqual(after.state.pos, before.state.pos, 'not moved');
  assert.equal(after.state.battery_Wh, before.state.battery_Wh, 'a parked machine draws no power');
  assert.equal(after.thing.status, 'idle');
  // The victim drives through the ring of flat machines without a detour.
  h.world.command(victim, 'v-idle', { kind: 'go_to', pos: [140, 0] });
  await h.at(h.time + 60000);
  assert.equal(h.status('v-idle'), 'stopped/done');
  assert.ok(h.world.get('v-idle').thing.plan_seq === null);

  await h.until(() => h.world.get('v-low').thing.status === 'stopped', 5 * 3600000, 1000);
  assert.equal(h.status('v-low'), 'stopped/done', 'the victim charged from its own bank');
  assert.ok(h.world.get('v-low').state.battery_Wh > cap * 0.97);
  await h.until(() => h.world.get('g-pit').thing.status === 'stopped', 5 * 3600000, 60000);
  assert.equal(h.status('g-leech'), 'stopped/no_charge', 'FOUNDER power serves FOUNDER machines only');
  assert.equal(h.status('g-thief'), 'stopped/no_charge', 'and a player’s bank serves its owner only');
  // An unauthorised visitor keeps its position and can leave. It cannot hold up the cut.
  const pit = h.world.scan('jezero', [300, 0], 17, 1).cells.map(([y]) => y);
  assert.ok(Math.min(...pit) < -0.5, 'the pit was dug');
  const under = h.world.scan('jezero', [300, 0], 5, 1).cells.map(([y]) => y);
  assert.ok(under.some((y) => y < -0.05), 'the unauthorised visitor did not hold the ground');
  h.world.command(victim, 'v-guest', { kind: 'go_to', pos: [200, 0] });
  await h.until(() => h.world.get('v-guest').thing.status === 'stopped', 1200000);
  assert.ok(h.status('v-guest') !== 'stopped/no_entry', 'the rules permit leaving, even after the ground changed');
});

test('road keep-outs detect crossings between samples and near rectangle corners', () => {
  assert.equal(segmentMeetsRect([-1600, 0], [1600, 0], [49, -2, 53, 2], 2), true);
  assert.equal(segmentMeetsRect([0, 0], [10, 10], [11, 10, 12, 11], 1), true);
  assert.equal(segmentMeetsRect([0, 0], [10, 10], [11, 11, 12, 12], 1), false);
});

test('a concave exhibit fence follows the polygon, and work cannot straddle its notch', async (t) => {
  const polygon = [[0, 0], [100, 0], [100, 100], [65, 100], [65, 35], [35, 35], [35, 100], [0, 100]];
  const fenced = parseAreas([{ id: 'concave', kind: 'district', polygon }], 'jezero');
  const h = await harness(t, { areas: new Map([['jezero', fenced]]) });
  const ann = h.player('Ann'), mule = h.design('hauler.json'), digger = h.design('starter-digger.json');
  h.plot(ann, [200, 0]);
  h.add(make('visitor', ann, mule, { pos: [50, 140], program: [{ kind: 'go_to', pos: [50, 65] }] }),
    make('founder', h.founder, digger, { pos: [28, 60], program: [{ kind: 'dig', from: [31, 60], to: [35, 60], depth_m: 0.1 }] }));
  await h.at(EPOCH + 120000);
  assert.deepEqual(h.world.get('visitor').state.pos, [50, 65]);
  assert.equal(h.status('founder'), 'stopped/no_rights');
});

test('a drive with too little energy to cross an open foreign plot stays outside it', async (t) => {
  const h = await harness(t);
  const ann = h.player('Ann'), bob = h.player('Bob'), mule = h.design('hauler.json');
  const plot = h.plot(ann, [0, 0]);
  h.plot(bob, [0, 200]);
  h.world.land.open(ann, plot.id, true);
  h.add(make('short', bob, mule, { pos: [80, 0], battery_Wh: 40,
    program: [{ kind: 'go_to', pos: [-80, 0] }] }));
  await h.at(EPOCH + 300000);
  assert.deepEqual(h.world.get('short').state.pos, [80, 0]);
  assert.equal(h.status('short'), 'stopped/no_entry');
});

test('a socket opens only its own plot and only for the charge approach, with protection ending at the charge boundary', async (t) => {
  const h = await harness(t);
  const ann = h.player('Ann'), bob = h.player('Bob'), tom = h.player('Tom');
  const buggy = h.design('starter-buggy.json'), battery = h.design('battery-bank.json');
  const asModel = (design) => machineModel(design.stats, JSON.parse(design.json));
  const spec = asModel(buggy), bankModel = asModel(battery);
  const bank = make('bank', ann, battery, { kind: 'placement' });
  const visitor = make('visitor', bob, buggy, { pos: [-80, 0] });
  const other = make('unauthorised', tom, buggy, { pos: [-80, 0] });
  const work = make('worker', ann, buggy, { pos: [-20, 0] });
  const land = new Land('jezero', h.founder.id);
  land.add({ id: 'source-plot', owner: ann, rect: [-60, -60, 60, 60], kind: 'plot', open: false });
  land.add({ id: 'other-plot', owner: tom, rect: [75, -60, 195, 60], kind: 'plot', open: false });
  const grant = { budget_J: 30000, tag: { price: 1000 } }, calls = [];
  const site = {
    founder: h.founder.id, land, space: new Space(), edits: new Space(), positions: new Space(),
    things: new Map([[bank.id, bank]]), model: (id) => id === buggy.id ? spec : bankModel,
    provider: { ...flat, bounds: [-1000, -1000, 1000, 1000] }, ground: createGround(() => 0, () => 'regolith'),
    socket(owner, source, time) {
      calls.push([owner, source.id, time]);
      return owner === bob.id ? grant : null;
    },
  };
  site.reach = new Reach(site);
  const port = [-8, 0], visit = powerVisit(site, visitor, bank.id, EPOCH);
  assert.deepEqual(calls, [[bob.id, bank.id, EPOCH]]);
  assert.equal(powerVisit(site, bank, bank.id, EPOCH), null, 'own banks never ask');
  assert.equal(powerVisit(site, other, bank.id, EPOCH), null);
  const runDrive = (thing, target, permit) => {
    const route = drive(site, thing, spec, target, EPOCH, false, permit);
    for (let result = route.next(); ; result = route.next()) if (result.done) return result.value;
  };
  assert.equal(runDrive(visitor, port).stop, 'no_entry');
  assert.equal(runDrive(other, port).stop, 'no_entry');
  assert.equal(runDrive(visitor, port, visit).current.kind, 'drive');
  assert.equal(runDrive(visitor, [-32, 0], visit).stop, 'no_entry', 'the rest of the plot is closed');
  assert.equal(runDrive(visitor, [85, 0], visit).stop, 'no_entry', 'another plot never opens');
  assert.equal(land.mayWork(bob.id, [-10, -1, -6, 1]), false);
  assert.equal(site.reach.connected(bob.id, visitor.state.pos, port, 128, visit.plot), true);
  assert.equal(site.reach.connected(bob.id, visitor.state.pos, port, 128), false);
  assert.equal(site.reach.connected(bob.id, visitor.state.pos, port, 128, undefined, ann.id), true);

  const charging = { ...visitor, state: { ...visitor.state, pos: port }, visit };
  const until = EPOCH + 1000, box = [-10, -1, -6, 1];
  charging.plan = [segment('charge', EPOCH, 1000, charging.state)];
  site.things.set(charging.id, charging);
  site.positions.add(charging.id, box, charging.id);
  assert.equal(mayStand(site, charging, spec, port, visit), true);
  assert.equal(protectedIn(site, work, box, until - 1), 'fixed');
  assert.equal(protectedIn(site, work, box, until), null);
  assert.equal(runDrive(charging, [-80, 0]).current.kind, 'drive');
  land.add({ ...land.parcels.get(visit.plot), owner: tom });
  assert.equal(mayStand(site, charging, spec, port, visit), false, 'the former owner cannot open the new owner’s plot');
});

test('a plot owner cannot tip a pile where a paid-socket visitor is about to stand', async (t) => {
  let visitor;
  const h = await harness(t, { socket: (owner, bank) =>
    owner === visitor.id && bank.id === 'socket' ? { budget_J: 1000000000, tag: { kind: 'socket', price: 0 } } : null });
  const host = h.player('Host');
  visitor = h.player('Visitor');
  h.plot(host, [0, 0]);
  h.plot(visitor, [-220, 0]);
  const digger = h.design('starter-digger.json'), mule = h.design('hauler.json'), bank = h.design('battery-bank.json');
  h.add(make('guest', visitor, digger, { pos: [-80, 0], battery_Wh: digger.stats.perf.battery_Wh * 0.4 }),
    make('socket', host, bank, { kind: 'placement', pos: [-41, 0] }));
  h.world.command(visitor, 'guest', { kind: 'charge', source: 'socket' });
  await h.at();
  const approach = h.world.get('guest', visitor).thing.current;
  assert.equal(approach.kind, 'drive');
  const port = approach.end.pos, model = machineModel(mule.stats, JSON.parse(mule.json));
  const reach = radiusOf({ kind: 'machine', deployed: true }, model) + 1.3;
  const tipper = make('tipper', host, mule, { pos: [port[0] - reach, port[1]] });
  tipper.state.soil = [0, 2];
  h.add(tipper);
  await h.at(approach.t1 - 1000);
  h.world.command(host, 'tipper', { kind: 'dump', pos: port });
  await h.at(approach.t1 + 5000);
  assert.deepEqual(h.world.get('guest', visitor).state.pos, port);
  assert.equal(h.status('guest'), 'waiting/charger_queue');
  assert.equal(h.world.scan('jezero', port, 1).cells[0][0], 0);
  assert.equal(h.world.get('tipper').state.load_m3, 2);
});

test('a cut or pile must clear the actual wheels of a long-wheelbase rental', async (t) => {
  let lessor;
  const h = await harness(t, { lessor: (id) => id === 'rental' ? lessor.id : null });
  lessor = h.player('Lessor');
  const renter = h.player('Renter');
  h.plot(lessor, [0, 0]);
  h.plot(renter, [-200, 0]);
  const long = h.design('starter-buggy.json', (design) => {
    design.name = 'Long-wheelbase rental';
    for (const part of design.parts) if (part.type === 'wheel') part.pos[0] = Math.sign(part.pos[0]) * 8;
  });
  const mule = h.design('hauler.json'), tipper = make('tipper', lessor, mule, { pos: [12, 0.62] });
  tipper.state.soil = [0, 2];
  h.add(make('rental', renter, long), tipper);
  h.close();
  await h.open();
  h.world.command(lessor, 'tipper', { kind: 'dump', pos: [7.5, 0.62] });
  await h.at(EPOCH + 45000);
  assert.equal(h.world.scan('jezero', [8, 0.62], 1).cells[0][0], 0);
  assert.equal(h.status('tipper'), 'stopped/dump_full');
  assert.equal(h.world.get('tipper').state.load_m3, 2);
});

test('a rented digger can park on its lessor’s closed plot without gaining the right to dig', async (t) => {
  const rentals = new Map();
  const h = await harness(t, { lessor: (id) => rentals.get(id) ?? null });
  const ann = h.player('Ann'), bob = h.player('Bob'), tom = h.player('Tom'), digger = h.design('starter-digger.json');
  const plot = h.plot(ann, [0, 0]);
  h.plot(bob, [200, 0]);
  h.add(make('rented', ann, digger, { pos: [-80, 0] }), make('visitor', bob, digger, { pos: [-80, 10] }));
  rentals.set('rented', ann.id);
  h.world.setOwner('rented', bob);
  const driveTo = (pos) => ({ kind: 'go_to', pos });
  h.world.command(bob, 'rented', driveTo([0, 0]));
  h.world.command(bob, 'visitor', driveTo([0, 10]));
  await h.at(EPOCH + 180000);
  assert.equal(h.status('visitor'), 'stopped/no_entry');
  assert.equal(h.status('rented'), 'stopped/done');
  assert.deepEqual(h.world.get('rented').state.pos, [0, 0]);
  h.close();
  await h.open();
  assert.equal(code(() => h.world.command(bob, 'rented', dig([0, 0], [2, 1]))), 'no_rights');
  h.world.program(bob, 'rented', [dig([0, 0], [2, 1])]);
  await h.at(h.time + 1000);
  assert.equal(h.status('rented'), 'stopped/no_rights');
  const wait = [{ kind: 'wait', seconds: 60 }];
  h.world.program(bob, 'rented', wait);
  await h.at(h.time + 1000);
  assert.equal(h.world.get('rented').state.activity, 'wait');
  h.world.setParcelOwner(plot.id, tom, h.time);
  assert.equal(h.status('rented'), 'stopped/owner_changed');
  assert.equal(code(() => h.world.program(bob, 'rented', wait)), 'no_entry');
  h.world.command(bob, 'rented', driveTo([-80, 0]));
  await h.at(h.time + 180000);
  assert.deepEqual(h.world.get('rented').state.pos, [-80, 0]);
});

test('a renter’s machines can charge and discharge at their bank on the lessor’s closed plot', async (t) => {
  const rentals = new Map(), enquiries = [];
  const h = await harness(t, { lessor: (id) => rentals.get(id) ?? null, socket: (owner, source) => {
    enquiries.push([owner, source.id]);
    return null;
  } });
  const ann = h.player('Ann'), bob = h.player('Bob'), tom = h.player('Tom');
  const rover = h.design('starter-buggy.json'), bank = h.design('battery-bank.json');
  const plot = h.plot(ann, [0, 0]);
  h.plot(bob, [-200, 0]);
  const capacity = rover.stats.perf.battery_Wh;
  const outside = [-80, 0], driveOut = { kind: 'go_to', pos: outside };
  h.add(make('bank', ann, bank, { kind: 'placement', battery_Wh: bank.stats.perf.battery_Wh / 2 }),
    make('rover', bob, rover, { pos: outside, battery_Wh: capacity / 2 }));
  rentals.set('bank', ann.id);
  h.world.setOwner('bank', bob);

  for (const [kind, step] of [['charge', { source: 'bank', to_fraction: 0.65 }], ['discharge', { to: 'bank', to_fraction: 0.4 }]]) {
    h.world.command(bob, 'rover', { kind, ...step });
    await h.until(() => h.world.get('rover').state.activity === kind, 180000, 1000);
    const { state } = h.world.get('rover');
    assert.equal(state.activity, kind);
    assert.ok(inside(plot.rect, state.pos));
    await h.until(() => h.status('rover').startsWith('stopped'), 3600000, 1000);
    assert.equal(h.status('rover'), 'stopped/done');
    assert.equal(code(() => h.world.program(bob, 'rover', [{ kind: 'wait', seconds: 20 }])), 'no_entry');
    h.world.command(bob, 'rover', driveOut);
    await h.at(h.time + 180000);
    assert.deepEqual(h.world.get('rover').state.pos, outside);
  }
  const charge = { kind: 'charge', source: 'bank', to_fraction: 0.65 };
  h.world.command(bob, 'rover', charge);
  await h.at(h.time + 1000);
  const approach = h.world.get('rover').state;
  assert.equal(approach.activity, 'drive');
  assert.equal(inside(plot.rect, approach.pos), false);
  assert.deepEqual(enquiries, [], 'own banks never ask');
  h.world.setOwner('bank', ann, h.time);
  rentals.delete('bank');
  await h.at(h.time + 180000);
  assert.equal(h.status('rover'), 'stopped/no_charge');
  assert.deepEqual(h.world.get('rover').state.pos, approach.pos);

  rentals.set('bank', ann.id);
  h.world.setOwner('bank', bob, h.time);
  h.world.setParcelOwner(plot.id, tom, h.time);
  h.world.command(bob, 'rover', charge);
  await h.at(h.time + 1000);
  assert.equal(h.status('rover'), 'stopped/no_entry');
  assert.deepEqual(h.world.get('rover').state.pos, approach.pos);
});

test('makeWorld forwards a foreign socket enquiry with the source, owner and job time', async (t) => {
  const calls = [];
  const h = await harness(t, { socket: (owner, source, time) => { calls.push([owner, source.id, time]); return null; } });
  const ann = h.player('Ann'), bob = h.player('Bob'), rover = h.design('starter-buggy.json'), bank = h.design('battery-bank.json');
  h.plot(ann, [0, 0]);
  h.plot(bob, [200, 0]);
  h.add(make('bank', ann, bank, { kind: 'placement' }), make('visitor', bob, rover, { pos: [-80, 0], battery_Wh: 800 }));
  h.world.command(bob, 'visitor', { kind: 'charge', source: 'bank' });
  await h.at(EPOCH + 1000);
  assert.ok(calls.some(([owner, source, time]) => owner === bob.id && source === 'bank' && time === EPOCH));
  assert.deepEqual(h.world.get('visitor').state.pos, [-80, 0]);
});
