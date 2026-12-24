// The layouts as slice 2 needs them (docs/ECONOMY.md, "Owners that are not
// players"): no fleet field among FOUNDER's areas, an area under every work of
// the exhibit's programs, three public reactors a site, and every
// landing spot within the engine's reach of one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { PUBLIC } from '../../shared/constants.js';
import { computeDesign } from '../../shared/design.js';
import { machineModel } from '../../shared/sim/model.js';
import { PROGRAM_LIMITS } from '../../shared/sim/program.js';
import { programWorks, workAreas } from '../../tools/base/workareas.mjs';
import { SITES } from '../input.js';
import { LANDING } from '../landing.js';
import { publicReactorId, seedSeason0 } from '../season0.js';
import { openStore } from '../storage.js';
import { validateWorldProgram } from '../world-program.js';
import { inPolygon, Land, parseAreas } from '../world-land.js';
import { root } from './fixture.js';
import { temp } from './world-fixture.js';

const read = (file) => JSON.parse(readFileSync(path.join(root, file), 'utf8'));
const layouts = Object.fromEntries(SITES.map((site) => [site, read(`content/season0/site-${site}.json`)]));
const landings = Object.fromEntries(SITES.map((site) => [site, read(`content/landing/${site}.json`)]));
const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const model = (file) => { const design = read('content/season0/' + file); return machineModel(computeDesign(design), design); };

test('the fleet fields are not FOUNDER areas, and every work of an exhibit program lies in one area FOUNDER may work', () => {
  for (const site of SITES) {
    const layout = layouts[site], founder = 'founder';
    assert.deepEqual(layout.areas.filter((a) => a.id.startsWith('fleet-field')), [], site);
    // The site file is what tools/base/workareas.mjs makes of it.
    const again = structuredClone(layout);
    workAreas(again);
    assert.deepEqual(again.areas, layout.areas, `run node tools/base/workareas.mjs ${site}`);
    const land = new Land(site, founder);
    for (const area of parseAreas(layout.areas, site)) land.add({ ...area, site, owner: { id: founder, name: 'FOUNDER' } });
    let works = 0;
    for (const machine of layout.machines) {
      for (const work of programWorks(machine)) {
        works++;
        assert.ok(land.mayWork(founder, work.box), `${site} ${machine.key}: ${work.kind} at ${work.box.map(Math.round)} is in no one area`);
      }
    }
    assert.ok(!layout.machines.length || works > 30, `${site}: ${works} works`);
    // No landing spot's plot, with the gap every parcel keeps, meets an area: plots are registered on open ground.
    const half = LANDING.plot_side_m / 2 + LANDING.plot_gap_m;
    for (const spot of landings[site].spots) {
      const corners = [[-half, -half], [half, -half], [half, half], [-half, half], [0, 0]].map(([dx, dz]) => [spot.pos[0] + dx, spot.pos[1] + dz]);
      for (const area of layout.areas) {
        assert.ok(!corners.some(([x, z]) => inPolygon(area.polygon, x, z)) && !area.polygon.some(([x, z]) => Math.abs(x - spot.pos[0]) < half && Math.abs(z - spot.pos[1]) < half),
          `${site} ${spot.id} meets ${area.id}`);
      }
    }
  }
});

test('three public reactors a site are seeded as PUBLIC’s placements of the stock reactor, where the landing file puts them', async (t) => {
  const store = openStore(await temp(t), 7);
  t.after(() => store.close());
  const seeds = seedSeason0(store, path.join(root, 'content/season0')), pub = store.ensurePublic();
  const reactor = store.seededDesign('reactor-unit.json'), keepOut = model('reactor-unit.json').structure_radius_m;
  for (const site of SITES) {
    const mine = seeds.get(site).filter((entry) => entry.owner.id === pub.id), listed = landings[site].public_reactors;
    assert.deepEqual(mine.map(({ id, design_id, kind, pos }) => ({ id, design_id, kind, pos })),
      listed.positions.map(({ pos }, i) => ({ id: publicReactorId(site, i + 1), design_id: reactor.id, kind: 'placement', pos })));
    assert.equal(mine.length, 3);
    assert.equal(listed.owner, PUBLIC.name);
    assert.equal(listed.keep_out_m, keepOut);
    // No keep-out meets another, a plot or an area: a machine can stand in charge range all the way round.
    const room = keepOut + 2 * 3 + PROGRAM_LIMITS.charge_range_m, half = LANDING.plot_side_m / 2;
    for (const { pos } of listed.positions) {
      for (const other of listed.positions) assert.ok(other.pos === pos || far(pos, other.pos) > 2 * room, `${site}: two reactors ${Math.round(far(pos, other.pos))} m apart`);
      for (const spot of landings[site].spots) {
        const dx = Math.max(0, Math.abs(spot.pos[0] - pos[0]) - half), dz = Math.max(0, Math.abs(spot.pos[1] - pos[1]) - half);
        assert.ok(Math.hypot(dx, dz) > room, `${site}: ${spot.id} within ${Math.round(Math.hypot(dx, dz))} m of a reactor`);
      }
      for (const area of layouts[site].areas) assert.ok(!inPolygon(area.polygon, pos[0], pos[1]) && area.polygon.every((p) => far(p, pos) > room), `${site}: a reactor at ${area.id}`);
    }
  }
});

test('every landing spot reaches a public reactor: the file says which, and the nearest is within a drive', () => {
  for (const site of SITES) {
    const { spots, public_reactors: { positions }, rejected, rules } = landings[site];
    // (Korolev is a curated cluster of 15 under the glacier wall.)
    assert.ok(spots.length >= (site === 'korolev' ? 15 : 50), `${site}: ${spots.length} spots`);
    for (const spot of spots) {
      // (tools/landing/reach.mjs drove a small machine and a large one there and back on a bare charge and go_to)
      assert.ok(spot.reactors.length >= 1 && spot.reactors.every((n) => Number.isInteger(n) && positions[n - 1]) && new Set(spot.reactors).size === spot.reactors.length, spot.id);
      assert.equal(spot.reactor_m, Math.round(Math.min(...spot.reactors.map((n) => far(spot.pos, positions[n - 1].pos)))));
      assert.ok(spot.reactor_m <= rules.travel_m);
    }
    for (const { id, why } of rejected) assert.ok(why.length, id);
  }
});

test('the quarry and fill crews are seeded with programs the world accepts, each digger with a way out of its cut', async (t) => {
  const store = openStore(await temp(t), 7);
  t.after(() => store.close());
  const seeds = seedSeason0(store, path.join(root, 'content/season0'));
  for (const site of SITES) {
    const machines = new Map(seeds.get(site).filter((entry) => entry.kind === 'machine').map((entry) => [entry.id.replace(`season0-${site}-machine-`, ''), entry]));
    // (a layout whose program the seeding refused would leave the machine out altogether)
    for (const m of layouts[site].machines) assert.ok(machines.has(m.key), `${site} ${m.key} is seeded`);
    for (const m of layouts[site].machines.filter((x) => x.program)) assert.equal(validateWorldProgram(m.program), null, `${site} ${m.key}`);
    const text = (key) => JSON.stringify(machines.get(key)?.program ?? null);
    for (const key of ['excavator-1', 'excavator-2']) {
      // Where the drive out to the loading point finds no path: the engine's escape ramp, then the drive again.
      assert.match(text(key), /"kind":"go_to","pos":\[[-\d.,]+\],"on":\{"no_path":\[\{"kind":"dig","escape":\[/, `${site} ${key}`);
      // The last bench's refusals wait half an hour: a round of them must not follow another in one forecast.
      assert.match(text(key), /"no_exit":\[\{"kind":"wait","seconds":1800\}\]/, `${site} ${key}`);
    }
    // The two fill-stock graders have no orders: nothing works inside a footprint that is being stacked.
    for (const key of ['grader-4', 'grader-5']) assert.equal(machines.get(key).program, undefined, `${site} ${key}`);
  }
});
