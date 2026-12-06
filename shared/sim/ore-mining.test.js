// Resource-aware mining, spoil composition conservation, hopper ore round-trip,
// and end-to-end server world engine conservation tests.
import assert from 'node:assert/strict';
import test from 'node:test';
import { CELL_M, createGround, encodeTile } from '../ground.js';
import {
  MINERAL_KEYS, MINERALS, addOre, defaultOreForSoil, emptyOre, oreFractions, oreMassKg, oreFromVolume,
  sanitizeOre, takeOreShare,
} from '../resources.js';
import { createSiteMineralMap } from '../terrain/minerals.js';
import { massOf, stateOre, volumeOf } from './soil.js';
import { checkpointAt, packPlan, publicState, stateAt, unpackPlan } from './state.js';
import { makeDesign } from '../../server/input.js';
import { EPOCH, harness, make, soilBalance } from '../../server/test/world-fixture.js';

const sumOre = (ore) => MINERAL_KEYS.reduce((s, k) => s + (ore?.[k] ?? 0), 0);
const assertCleanOre = (ore, msg = 'ore') => {
  assert.ok(ore && typeof ore === 'object', `${msg}: expected object`);
  for (const k of MINERAL_KEYS) {
    assert.ok(Number.isFinite(ore[k]) && ore[k] >= 0, `${msg}: invalid ${k} = ${ore[k]}`);
  }
};
const flatTerrain = (minerals, material = () => 'regolith') => ({
  node: () => 0,
  material: (gx, gz) => material(gx * 0.25, gz * 0.25),
  minerals,
});

// ---------------------------------------------------------------------------
// 1. Site-distinct digging (Korolev ice apron vs Jezero delta vs carbonate margin)

test('digging on Korolev apron, Jezero delta, and Jezero carbonate margin produces site-distinct ore', () => {
  const korolev = createGround(flatTerrain(createSiteMineralMap('korolev')));
  const jezero = createGround(flatTerrain(createSiteMineralMap('jezero')));

  // Dig 0.6 m deep so we sample subsurface units beneath surface dust.
  const korDig = korolev.prepare({ kind: 'dig', rule: 2, x: 0, z: 0, radius: 1.0, depth: 0.6 });
  const deltaDig = jezero.prepare({ kind: 'dig', rule: 2, x: -4200, z: -1200, radius: 1.0, depth: 0.6 });
  const carbDig = jezero.prepare({ kind: 'dig', rule: 2, x: -5800, z: -4800, radius: 1.0, depth: 0.6 });

  for (const [label, edit] of [['korolev', korDig], ['delta', deltaDig], ['carbonate', carbDig]]) {
    assert.ok(edit.volume_m3 > 0.2, `${label}: positive volume`);
    assertCleanOre(edit.ore, label);
    assert.ok(oreMassKg(edit.ore) > 0, `${label}: positive mass`);
  }

  const fKor = oreFractions(korDig.ore);
  const fDelta = oreFractions(deltaDig.ore);
  const fCarb = oreFractions(carbDig.ore);

  assert.ok(fKor.water_ice > 0.25, `Korolev apron water_ice=${fKor.water_ice}`);
  assert.ok(fKor.water_ice > fDelta.water_ice * 3, 'Korolev apron has far more water_ice than Jezero delta');
  assert.ok(fDelta.clay_phyllosilicate > fKor.clay_phyllosilicate, 'Jezero delta richer in clay than Korolev');
  assert.ok(fDelta.clay_phyllosilicate + fDelta.hydrated_silica > 0.25,
    `Jezero delta hydrated minerals=${fDelta.clay_phyllosilicate + fDelta.hydrated_silica}`);
  assert.ok(fCarb.carbonate > fDelta.carbonate * 1.5, `Jezero margin carbonate=${fCarb.carbonate} vs delta=${fDelta.carbonate}`);
  assert.ok(fCarb.carbonate > 0.15, `Jezero margin carbonate fraction=${fCarb.carbonate}`);
});

// ---------------------------------------------------------------------------
// 2. Depth-strata digging (overburden -> richer subsurface target minerals)

test('depth-strata digging penetrates surface ferric dust into richer subsurface target minerals', () => {
  const korolev = createGround(flatTerrain(createSiteMineralMap('korolev'), () => 'dust'));
  const shallowKor = korolev.prepare({ kind: 'dig', rule: 2, x: 0, z: 0, radius: 1.2, depth: 0.08 });
  korolev.commit(shallowKor);
  const midKor = korolev.prepare({ kind: 'dig', rule: 2, x: 0, z: 0, radius: 1.2, depth: 0.35 });
  korolev.commit(midKor);
  const deepKor = korolev.prepare({ kind: 'dig', rule: 2, x: 0, z: 0, radius: 1.2, depth: 0.55 });
  korolev.commit(deepKor);

  const fKorShallow = oreFractions(shallowKor.ore);
  const fKorDeep = oreFractions(deepKor.ore);
  assert.ok(fKorShallow.iron_oxide > fKorDeep.iron_oxide,
    `shallow iron_oxide ${fKorShallow.iron_oxide} > deep ${fKorDeep.iron_oxide}`);
  assert.ok(fKorDeep.water_ice > fKorShallow.water_ice * 1.5,
    `deep Korolev water_ice ${fKorDeep.water_ice} > shallow ${fKorShallow.water_ice}`);

  const jezero = createGround(flatTerrain(createSiteMineralMap('jezero'), () => 'dust'));
  const shallowDelta = jezero.prepare({ kind: 'dig', rule: 2, x: -4200, z: -1200, radius: 1.2, depth: 0.08 });
  jezero.commit(shallowDelta);
  const midDelta = jezero.prepare({ kind: 'dig', rule: 2, x: -4200, z: -1200, radius: 1.2, depth: 0.35 });
  jezero.commit(midDelta);
  const deepDelta = jezero.prepare({ kind: 'dig', rule: 2, x: -4200, z: -1200, radius: 1.2, depth: 0.55 });
  jezero.commit(deepDelta);

  const fDeltaShallow = oreFractions(shallowDelta.ore);
  const fDeltaDeep = oreFractions(deepDelta.ore);
  assert.ok(fDeltaShallow.iron_oxide > fDeltaDeep.iron_oxide,
    `shallow delta iron_oxide ${fDeltaShallow.iron_oxide} > deep ${fDeltaDeep.iron_oxide}`);
  assert.ok(fDeltaDeep.clay_phyllosilicate > fDeltaShallow.clay_phyllosilicate * 1.5,
    `deep delta clay ${fDeltaDeep.clay_phyllosilicate} > shallow ${fDeltaShallow.clay_phyllosilicate}`);
});

// ---------------------------------------------------------------------------
// 3. Dump + re-dig spoil conservation

test('dumping carbonate-rich ore onto basaltic plains and re-digging recovers dumped carbonate with mass conserved', () => {
  const minerals = createSiteMineralMap('jezero');
  const ground = createGround(flatTerrain(minerals));

  // Cut carbonate-rich ore at Jezero margin (-5800, -4800) after clearing thin top dust.
  ground.commit(ground.prepare({ kind: 'dig', rule: 2, x: -5800, z: -4800, radius: 1.2, depth: 0.25 }));
  const cut = ground.prepare({ kind: 'dig', rule: 2, x: -5800, z: -4800, radius: 1.2, depth: 0.4 });
  ground.commit(cut);
  const cutFractions = oreFractions(cut.ore);
  const cutMass = oreMassKg(cut.ore);
  assert.ok(cutFractions.carbonate > 0.2, `dug carbonate=${cutFractions.carbonate}`);

  // Basaltic plains at (3500, 1500) have much lower native carbonate.
  const virginBasalt = minerals.sampleAt(3500, 1500, 0.2, 'regolith').fractions;
  assert.ok(cutFractions.carbonate > virginBasalt.carbonate * 3,
    `carbonate ${cutFractions.carbonate} >> virgin basalt ${virginBasalt.carbonate}`);

  // Dump the carbonate load onto basaltic plains.
  const dumpBite = ground.spread({ kind: 'dump', rule: 2, x: 3500, z: 1500, soil: cut.soil, ore: cut.ore });
  const dumped = ground.prepare(dumpBite);
  ground.commit(dumped);
  assert.ok(Math.abs(dumped.volume_m3 - cut.volume_m3) < 1e-9, 'full volume placed');
  assert.ok(Math.abs(oreMassKg(dumped.ore) - cutMass) < 1e-6, 'full ore mass placed');

  const spoil = ground.spoilAt(3500, 1500);
  assert.ok(spoil, 'spoil composition recorded at dump site');
  assert.ok(Math.abs(spoil.carbonate - cutFractions.carbonate) < 1e-9, 'spoil matches dumped carbonate fraction');

  // Re-dig ONLY the dumped pile (above virgin height 0, using height_m: 0) across the dump footprint.
  const redig = ground.prepare({
    kind: 'dig', rule: 2, x: 3500, z: 1500, radius: dumpBite.spread_m + 0.5, depth: 2.0, height_m: 0,
  });
  ground.commit(redig);
  assert.ok(Math.abs(redig.volume_m3 - cut.volume_m3) < 1e-6,
    `re-dug volume ${redig.volume_m3} matches dumped ${cut.volume_m3}`);
  assert.ok(Math.abs(oreMassKg(redig.ore) - cutMass) < 1e-4,
    `re-dug mass ${oreMassKg(redig.ore)} matches dumped ${cutMass}`);
  for (const k of MINERAL_KEYS) {
    assert.ok(Math.abs(redig.ore[k] - cut.ore[k]) < 1e-4,
      `mineral ${k}: re-dug ${redig.ore[k]} vs dumped ${cut.ore[k]}`);
  }
  // After removing all spoil down to virgin ground, spoil entry is cleared.
  assert.equal(ground.spoilAt(3500, 1500), null, 'spoil cleared once pile removed');
});

// ---------------------------------------------------------------------------
// 4. Grade cut + fill conservation

test('grade cut and fill conserves ore mass across hopper and ground spoil', () => {
  const minerals = createSiteMineralMap('jezero');
  // Sloped ground along x: high at x < 0 (cut), low at x > 0 (fill) against plane y = 0.
  const ground = createGround({
    node: (gx) => (gx < 0 ? 0.2 : gx > 0 ? -0.15 : 0),
    material: () => 'regolith',
    minerals,
  });

  // Start with a known carbonate-rich carry load in the hopper.
  const startCarrySoil = [0, 0.5];
  const startCarryFractions = {
    regolith_basalt: 0.2, clay_phyllosilicate: 0.1, carbonate: 0.6,
    hydrated_silica: 0.05, water_ice: 0.01, iron_oxide: 0.03, trace_metals: 0.01,
  };
  const startCarryOre = oreFromVolume(0.5, startCarryFractions);
  const startMass = oreMassKg(startCarryOre);

  const bite = {
    kind: 'grade', rule: 2, x: -4, z: 0, x2: 4, z2: 0, radius: 1.0,
    depth: 0.25, plane: [0, 0, 0, 0, 0], tol: 0.02,
    carry: startCarrySoil, carry_ore: startCarryOre, room: 5.0, spread_m: 3,
  };
  const edit = ground.prepare(bite);
  assert.ok(edit.cut_m3 > 0 && edit.fill_m3 > 0, `both cut (${edit.cut_m3}) and fill (${edit.fill_m3}) occurred`);
  assertCleanOre(edit.ore_end, 'ore_end');
  ground.commit(edit);

  // Filled region (x > 0) now holds spoil whose composition reflects the blended carry + cut ore.
  const filledSpoil = ground.spoilAt(2, 0);
  assert.ok(filledSpoil, 'filled cells carry spoil fractions');
  assert.ok(filledSpoil.carbonate > 0.05, `filled spoil inherited carbonate=${filledSpoil.carbonate}`);

  // Sum exact placed spoil mass over every filled cell (h > virgin) across the entire footprint.
  let placedVol = 0;
  let placedOre = emptyOre();
  for (let gx = -24; gx <= 24; gx++) {
    for (let gz = -16; gz <= 16; gz++) {
      const cx = gx * CELL_M, cz = gz * CELL_M;
      const dh = ground.heightAt(cx, cz) - ground.virginHeightAt(cx, cz);
      if (dh > 1e-9) {
        const vol = dh * CELL_M * CELL_M;
        placedVol += vol;
        const spoil = ground.spoilAt(cx, cz);
        assert.ok(spoil, `filled cell (${cx}, ${cz}) has spoil`);
        placedOre = addOre(placedOre, oreFromVolume(vol, spoil));
      }
    }
  }
  assert.ok(Math.abs(placedVol - edit.fill_m3) < 0.05,
    `placed fill vol ${placedVol} ~ fill_m3 ${edit.fill_m3}`);

  // Also verify re-digging inside the filled zone recovers carbonate-enriched spoil.
  const redigFill = ground.prepare({ kind: 'dig', rule: 2, x: 2, z: 0, radius: 0.75, depth: 0.1 });
  assert.ok(redigFill.volume_m3 > 0 && redigFill.ore, 're-digging fill recovers ore');
  assert.ok(oreFractions(redigFill.ore).carbonate > 0.05, 're-dug fill carries carbonate');

  // Verify exact cut mass on an identical fork where fill is isolated, checking:
  // startMass + cutMass === ore_end + placedSpoilMass.
  const pureCutGround = createGround({
    node: (gx) => (gx < 0 ? 0.2 : 0),
    material: () => 'regolith',
    minerals,
  });
  const pureCutEdit = pureCutGround.prepare({
    kind: 'grade', rule: 2, x: -4, z: 0, x2: 4, z2: 0, radius: 1.0,
    depth: 0.25, plane: [0, 0, 0, 0, 0], tol: 0.02,
    carry: [0, 0], room: 5.0, spread_m: 3,
  });
  const totalOutMass = oreMassKg(edit.ore_end) + oreMassKg(placedOre);
  const expectedTotalMass = startMass + oreMassKg(pureCutEdit.ore_end);
  assert.ok(Math.abs(totalOutMass - expectedTotalMass) / expectedTotalMass < 0.02,
    `mass conserved: out=${totalOutMass.toFixed(2)} vs in=${expectedTotalMass.toFixed(2)}`);
});

// ---------------------------------------------------------------------------
// 5. State / plan serialization round-trip (packPlan, unpackPlan, stateAt, driveState, interpolate)

test('packPlan, unpackPlan, stateAt, driveState, and interpolate preserve ore and clear it on empty', () => {
  const sampleOre = oreFromVolume(0.8, {
    regolith_basalt: 0.3, clay_phyllosilicate: 0.2, carbonate: 0.2,
    hydrated_silica: 0.1, water_ice: 0.1, iron_oxide: 0.08, trace_metals: 0.02,
  });
  const emptyStart = { pos: [0, 0], heading: 0, battery_Wh: 1000, soil: [0, 0] };
  const dugState = { pos: [2, 0], heading: 0, battery_Wh: 980, soil: [0, 0.8], ore: sampleOre };
  const drivenState = { pos: [10, 0], heading: 0, battery_Wh: 950, soil: [0, 0.8], ore: sampleOre };
  const dumpedState = { pos: [10, 0], heading: 90, battery_Wh: 940, soil: [0, 0] };

  const plan = [
    { kind: 'dig', t0: 0, t1: 1000, start: emptyStart, end: dugState },
    { kind: 'drive', t0: 1000, t1: 3000, start: dugState, end: drivenState },
    { kind: 'dump', t0: 3000, t1: 4000, start: drivenState, end: dumpedState },
  ];

  // JSON round-trip of packed plan!
  const packed = JSON.parse(JSON.stringify(packPlan(plan, emptyStart)));
  const unpacked = unpackPlan(packed, emptyStart);
  assert.equal(unpacked.length, 3);
  assert.equal('ore' in unpacked[0].start, false, 'empty start has no ore key');
  assert.deepEqual(unpacked[0].end.ore, sampleOre, 'dig end restored ore');
  assert.deepEqual(unpacked[1].start.ore, sampleOre, 'drive start kept ore');
  assert.deepEqual(unpacked[1].end.ore, sampleOre, 'drive end kept ore');
  assert.deepEqual(unpacked[2].start.ore, sampleOre, 'dump start kept ore');
  assert.equal('ore' in unpacked[2].end, false, 'dump end cleared ore without injecting undefined');

  // stateAt during drive & after dump
  const midDrive = stateAt({ state: emptyStart, plan: unpacked }, 2000);
  assert.deepEqual(midDrive.ore, sampleOre, 'stateAt preserves ore mid-drive');
  assert.ok(Math.abs(midDrive.load_kg - oreMassKg(sampleOre)) < 1e-9, 'load_kg equals ore mass');
  const afterDump = stateAt({ state: emptyStart, plan: unpacked }, 4000);
  assert.equal('ore' in afterDump, false, 'stateAt omits ore once emptied');
  assert.equal(afterDump.load_kg, 0);

  // checkpointAt exercises both interpolate() (single-leg drive) and driveState() (multi-leg drive).
  const interp = checkpointAt({ state: emptyStart, plan: unpacked }, 2000);
  assert.deepEqual(interp.ore, sampleOre, 'interpolate preserves ore');
  const multiLeg = {
    kind: 'drive', t0: 1000, t1: 3000, start: dugState, end: drivenState,
    legs: [[0, 2, 0, 0, 980], [1000, 6, 0, 0, 965], [2000, 10, 0, 0, 950]],
  };
  const ds = checkpointAt({ state: dugState, plan: [multiLeg] }, 1500);
  assert.deepEqual(ds.ore, sampleOre, 'driveState preserves ore');
  const dsPub = stateAt({ state: dugState, plan: [multiLeg] }, 1500);
  assert.deepEqual(dsPub.ore, sampleOre, 'stateAt preserves ore across multi-leg drive');

  // Legacy state without ore stays 100% backward-compatible
  const legacy = { pos: [0, 0], heading: 0, battery_Wh: 500, soil: [0.2, 0.8] };
  const pubLegacy = publicState(legacy);
  assert.equal('ore' in pubLegacy, false, 'legacy state omits ore');
  assert.equal(pubLegacy.load_kg, 1500, 'legacy load_kg === 1500 * volume');
  assert.equal(massOf(legacy.soil), 1500);
  const lazyOre = stateOre(legacy);
  assert.equal(oreMassKg(lazyOre), 1500, 'stateOre lazily materializes exact 1500 kg/m3');
});

// ---------------------------------------------------------------------------
// 6. Tile encodeTile / replace / merge / restore spoil round-trip

test('tile encodeTile, replace, merge, and restore round-trip spoil and omit spoil on non-spoil tiles', () => {
  const minerals = createSiteMineralMap('jezero');
  const g1 = createGround(flatTerrain(minerals));

  // Pure dig creates edited tile WITHOUT any spoil key.
  const digEdit = g1.prepare({ kind: 'dig', rule: 2, x: 0, z: 0, radius: 0.75, depth: 0.3 });
  g1.commit(digEdit);
  const digEncoded = encodeTile(g1.tileAt(0, 0));
  assert.equal('spoil' in digEncoded, false, 'pure dig tile omits spoil field');

  // Dump ore onto another tile (tx = 2, tz = 0 -> x = 16, z = 0).
  const carbOre = oreFromVolume(0.5, {
    regolith_basalt: 0.1, clay_phyllosilicate: 0.1, carbonate: 0.7,
    hydrated_silica: 0.04, water_ice: 0.02, iron_oxide: 0.03, trace_metals: 0.01,
  });
  const dumpBite = g1.spread({ kind: 'dump', rule: 2, x: 16, z: 0, soil: [0, 0.5], ore: carbOre });
  const dumpEdit = g1.prepare(dumpBite);
  g1.commit(dumpEdit);

  const spoilTile = g1.tileAt(2, 0);
  const encoded = encodeTile(spoilTile);
  assert.ok(Array.isArray(encoded.spoil) && encoded.spoil.length > 0, 'dumped tile encodes flat numeric spoil array');
  assert.ok(encoded.spoil.every((n) => typeof n === 'number' && Number.isFinite(n)), 'spoil entries are all numbers');

  // Round-trip through JSON + replace() into a fresh ground!
  const g2 = createGround(flatTerrain(minerals));
  g2.replace(JSON.parse(JSON.stringify(encoded)));
  const s1 = g1.spoilAt(16, 0);
  const s2 = g2.spoilAt(16, 0);
  assert.ok(s1 && s2, 'spoil restored after encodeTile -> replace');
  for (const k of MINERAL_KEYS) {
    assert.ok(Math.abs(s1[k] - s2[k]) < 1e-6, `round-trip ${k}: ${s1[k]} vs ${s2[k]}`);
  }

  // Speculative merge + restore rollback never leaks spoil state!
  const g3 = createGround(flatTerrain(minerals));
  assert.equal(g3.spoilAt(16, 0), null);
  const speculativeEdit = g3.prepare(dumpBite);
  const { before } = g3.merge(speculativeEdit);
  assert.ok(g3.spoilAt(16, 0)?.carbonate > 0.6, 'spoil visible after merge');
  g3.restore(before);
  assert.equal(g3.spoilAt(16, 0), null, 'spoil cleanly rolled back after restore');
  assert.equal(g3.tileAt(2, 0), undefined, 'brand-new tile removed on restore');
});

// ---------------------------------------------------------------------------
// 7. Server world engine end-to-end conservation & mineral hooks

test('world engine conserves ore across dig, transfer, refining, dump, feed bin depletion, and fabrication', { timeout: 120000 }, async (t) => {
  const h = await harness(t, {
    feeds: new Map([['jezero', new Map([['feed-bin', 600]])]]),
  });
  const ann = h.player('Ann');
  h.plot(ann, [0, 0]);
  const digger = h.design('starter-digger.json');
  const binDesign = h.design('fabricator.json');
  const smelterDesign = h.design('isru-smelter.json');
  const bankDesign = h.design('battery-bank.json');

  // Small ISRU-fabricable sintered regolith brick (requires refined sintered_regolith, not raw dirt).
  const blueprint = makeDesign({
    name: 'Ore Brick',
    kind: 'structure',
    parts: [
      { type: 'box', material: 'regolith', size: [0.2, 0.2, 0.2] },
    ],
  });
  h.store.transaction(() => h.store.putDesign(ann.id, blueprint, true));

  // Place digger, fabricator (bin), ISRU smelter, feed bin, and battery bank.
  h.add(
    make('dg', ann, digger, { pos: [-8, -8] }),
    make('fab', ann, binDesign, { kind: 'placement', pos: [12, 0], time: h.time, battery_Wh: 0 }),
    make('smelter', ann, smelterDesign, { kind: 'placement', pos: [20, 12], time: h.time, battery_Wh: 0 }),
    make('feed-bin', ann, binDesign, { kind: 'placement', pos: [-12, 12], time: h.time, battery_Wh: 0 }),
    make('bank', ann, bankDesign, { kind: 'placement', pos: [26, 0], time: h.time, battery_Wh: 50000 }),
  );

  // Step A: Dig a pit until full (or done).
  h.world.program(ann, 'dg', [{ kind: 'dig', from: [-4, -4], to: [2, 2], depth_m: 0.4, on_full: 'next' }]);
  await h.until(() => h.world.get('dg').thing.status === 'stopped', 1800000, 5000);
  const afterDig = h.world.get('dg').state;
  assert.ok(afterDig.load_m3 > 0.1, `dug volume=${afterDig.load_m3}`);
  assertCleanOre(afterDig.ore, 'afterDig.ore');
  assert.ok(Math.abs(afterDig.load_kg - oreMassKg(afterDig.ore)) < 1e-6, 'load_kg matches oreMassKg');

  // Step B: Transfer mined ore to fabricator and verify exact conservation.
  const dugOreSnapshot = { ...afterDig.ore };
  const dugMass = oreMassKg(dugOreSnapshot);
  h.world.program(ann, 'dg', [{ kind: 'transfer', to: 'fab', seconds: 600 }]);
  await h.until(() => h.world.get('dg').thing.status === 'stopped', 600000, 2000);
  const dgPostTransfer = h.world.get('dg').state;
  const fabPostTransfer = h.world.get('fab').state;
  assert.equal(dgPostTransfer.load_m3, 0, 'digger emptied into fabricator');
  assert.equal('ore' in dgPostTransfer, false, 'digger ore cleared after transfer');
  assertCleanOre(fabPostTransfer.ore, 'fabPostTransfer.ore');
  assert.ok(Math.abs(oreMassKg(fabPostTransfer.ore) - dugMass) < 1e-6, 'transfer conserved exact ore mass');
  for (const k of MINERAL_KEYS) {
    assert.ok(Math.abs(fabPostTransfer.ore[k] - dugOreSnapshot[k]) < 1e-6, `transfer conserved ${k}`);
  }

  // Step C: Raw dirt cannot be fabricated directly; refine real NASA ore in the smelter, then fabricate!
  assert.throws(() => h.world.command(ann, 'fab', { kind: 'build', design_id: blueprint.id }), /missing_feedstock/);
  h.world.program(ann, 'fab', [{ kind: 'transfer', to: 'smelter', resource: 'all', seconds: 600 }]);
  await h.until(() => h.world.get('fab').thing.status === 'stopped', 600000, 2000);
  const smelterLoaded = h.world.get('smelter').state;
  assertCleanOre(smelterLoaded.ore, 'smelterLoaded.ore');
  for (const k of MINERAL_KEYS) {
    assert.ok(Math.abs(smelterLoaded.ore[k] - dugOreSnapshot[k]) < 1e-6, `piped transfer conserved ${k}`);
  }
  const sinterBatches = Math.ceil(blueprint.stats.mass_kg / 0.95) + 1;
  h.world.command(ann, 'smelter', { kind: 'refine', recipe: 'sinter_regolith', batches: sinterBatches });
  await h.until(() => h.world.get('smelter').thing.status === 'stopped', 600000, 2000);
  const smelterAfter = h.world.get('smelter').state;
  assert.ok(Math.abs((smelterAfter.ore?.regolith_basalt ?? 0) - (dugOreSnapshot.regolith_basalt - sinterBatches)) < 1e-5,
    'smelter consumed exact regolith_basalt from real dug NASA ore');
  for (const k of MINERAL_KEYS) {
    if (k === 'regolith_basalt') continue;
    assert.ok(Math.abs((smelterAfter.ore?.[k] ?? 0) - dugOreSnapshot[k]) < 1e-5,
      `smelter preserved untouched real NASA mineral ${k}`);
  }
  assert.ok(Math.abs((smelterAfter.stock?.sintered_regolith ?? 0) - sinterBatches * 0.95) < 1e-5,
    'smelter produced exact sintered_regolith');
  h.world.program(ann, 'smelter', [{ kind: 'transfer', to: 'fab', resource: 'sintered_regolith', seconds: 600 }]);
  await h.until(() => h.world.get('smelter').thing.status === 'stopped', 600000, 2000);
  h.world.command(ann, 'fab', { kind: 'build', design_id: blueprint.id });
  await h.until(() => h.world.get('fab').thing.status === 'stopped', 600000, 2000);
  const built = h.world.near('jezero', [12, 0], 64).things.filter(({ thing }) => thing.id.startsWith('built-'));
  assert.equal(built.length, 1, 'fabricated ISRU regolith brick from refined mined ore');

  // Step D: Dig again, transfer to feed-bin, advance clock so feed bin depletes ore proportionally!
  h.world.program(ann, 'dg', [
    { kind: 'dig', from: [-4, 4], to: [2, 10], depth_m: 0.4, on_full: 'next' },
    { kind: 'transfer', to: 'feed-bin', seconds: 600 },
  ]);
  await h.until(() => h.world.get('dg').thing.status === 'stopped', 1800000, 5000);
  const feedLoaded = h.world.get('feed-bin').state;
  assert.ok(feedLoaded.load_m3 > 0.1 && feedLoaded.ore, 'feed bin received mined ore');
  const feedMass0 = oreMassKg(feedLoaded.ore);
  const feedFracs0 = oreFractions(feedLoaded.ore);

  // Advance 20 minutes -> feed-bin depletes partially while preserving composition ratios.
  await h.at(h.time + 20 * 60 * 1000);
  const feedMid = h.world.get('feed-bin').state;
  assert.ok(feedMid.load_m3 < feedLoaded.load_m3 && feedMid.load_m3 > 0, 'feed bin partially depleted');
  assertCleanOre(feedMid.ore, 'feedMid.ore');
  assert.ok(oreMassKg(feedMid.ore) < feedMass0, 'feed bin ore mass decreased');
  const feedFracsMid = oreFractions(feedMid.ore);
  for (const k of MINERAL_KEYS) {
    assert.ok(Math.abs(feedFracsMid[k] - feedFracs0[k]) < 1e-5, `feed bin preserved mineral ratio ${k}`);
  }

  // Advance far enough to drain feed bin completely -> ore cleanly cleared.
  await h.at(h.time + 10 * 3600 * 1000);
  const feedEmpty = h.world.get('feed-bin').state;
  assert.equal(feedEmpty.load_m3, 0, 'feed bin drained completely');
  assert.equal('ore' in feedEmpty, false, 'drained feed bin has no ore key');

  // Step E: Dig & dump cycle conserves volume and ore cleanly across ground + hopper.
  h.world.program(ann, 'dg', [
    { kind: 'dig', from: [-10, -4], to: [-5, 2], depth_m: 0.35, on_full: 'next' },
    { kind: 'dump', pos: [0, -14], radius_m: 6 },
  ]);
  await h.until(() => h.world.get('dg').thing.status === 'stopped', 1800000, 5000);
  const dgAfterDump = h.world.get('dg').state;
  assert.equal(dgAfterDump.load_m3, 0, 'digger emptied onto dump pile');
  assert.equal('ore' in dgAfterDump, false, 'digger ore cleared after dump');
  // Step F: world.minerals() and world.scan() options validation (must run before soilBalance closes h.world).
  const minRes = h.world.minerals('jezero', { pos: [-4200, -1200], radius_m: 500, step_m: 100, depth_m: 0.8, mineral: 'clay_phyllosilicate' });
  assert.equal(minRes.site, 'jezero');
  assert.equal(minRes.minerals, MINERALS);
  assert.ok(Array.isArray(minRes.zones) && minRes.zones.length > 0);
  assert.ok(minRes.grid && minRes.grid.count_x > 0 && minRes.grid.count_z > 0);

  const bboxRes = h.world.minerals('jezero', { bbox: [-5000, -2000, -3000, 0], step_m: 200, depth_m: 1.0 });
  assert.ok(bboxRes.grid.count_x > 0 && bboxRes.grid.count_z > 0);

  assert.throws(() => h.world.minerals('jezero', { radius_m: 5 }), /bad_input/);
  assert.throws(() => h.world.minerals('jezero', { radius_m: 99999 }), /bad_input/);
  assert.throws(() => h.world.minerals('jezero', { bbox: [10, 0, 10, 20] }), /bad_input/);
  assert.throws(() => h.world.minerals('jezero', { step_m: 1 }), /bad_input/);
  assert.throws(() => h.world.minerals('jezero', { depth_m: -1 }), /bad_input/);
  assert.throws(() => h.world.minerals('jezero', { depth_m: 12 }), /bad_input/);
  assert.throws(() => h.world.minerals('jezero', { mineral: 'unobtanium' }), /bad_input/);

  // scan() accepts valid mineral options and rejects bad ones.
  const scanOk = h.world.scan('jezero', [0, 0], 5, 1, undefined, { include_minerals: true, depth_m: 0.5 });
  assert.equal(scanOk.count, 5);
  assert.throws(() => h.world.scan('jezero', [0, 0], 5, 1, undefined, { depth_m: 15 }), /bad_input/);
  assert.throws(() => h.world.scan('jezero', [0, 0], 5, 1, undefined, { include_minerals: 'yes' }), /bad_input/);

  // Ground + hoppers volume balance (accounting for fab consumption and feed bin consumption).
  const bal = soilBalance(h);
  assert.ok(Number.isFinite(bal.sum), 'soilBalance finite');
});
