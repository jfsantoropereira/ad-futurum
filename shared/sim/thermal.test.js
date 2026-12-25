import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MARS } from '../constants.js';
import { MATERIALS } from '../materials.js';
import { SOL_MS } from '../marstime.js';
import {
  THERMAL_MATERIALS,
  BATTERY_THERMAL,
  ELECTRONICS_THERMAL,
  ISRU_THERMAL,
  RADIATOR_DEFAULTS,
  HEATER_DEFAULTS,
  validateThermalMaterials,
} from '../thermal-materials.js';
import { ADF1_FORMAT } from '../v3/contract.js';
import { evaluateAdf1 } from '../v3/pipeline.js';
import {
  siteAmbientAt,
  extractThermalModel,
  stepThermalNode,
  computeProximityHeat,
  analyzeThermal,
  registerThermalStage,
  DESIGN_AMBIENT,
} from './thermal.js';

// Fixed reference epoch in Mars northern spring/summer
const REF_MS = 1800000000000;

function makeBatteryPodAdf1({ insulated = false, heaterW = 1500, hasHeatExchanger = false } = {}) {
  const solids = [
    {
      id: 'hull',
      material: 'cfrp',
      cad: { op: 'shell', thickness: 0.008, target: { op: 'box', size: [1.2, 0.6, 1.0] } },
    },
  ];
  if (insulated) {
    solids.push({
      id: 'mli_wrap',
      material: 'insulation',
      cad: { op: 'shell', thickness: 0.03, target: { op: 'box', size: [1.26, 0.66, 1.06] } },
    });
  }
  const components = [
    { type: 'battery', link: 'pod', pos: [0, 0, 0], size: [0.8, 0.3, 0.6], chem: 'nmc' },
    { type: 'computer', link: 'pod', pos: [0.3, 0.1, 0], size: [0.15, 0.1, 0.15] },
  ];
  if (heaterW > 0) {
    components.push({ type: 'heater', link: 'pod', pos: [0, -0.1, 0], power_w: heaterW });
  }
  if (hasHeatExchanger) {
    components.push({ type: 'heat_exchanger', link: 'pod', pos: [0.5, 0, 0], area_m2: 1.5 });
  }
  return {
    format: ADF1_FORMAT,
    name: insulated ? 'Insulated Battery Pod' : 'Bare Battery Pod',
    kind: 'structure',
    links: [{ id: 'pod', root: true, pos: [0, 0.4, 0], solids }],
    components,
  };
}

function makeSmelterPlantAdf1({ radiatorAreaM2 = 0 } = {}) {
  const components = [
    { type: 'smelter', link: 'skid', pos: [0, 0.6, 0], size: [1.2, 1.0, 1.2] },
    { type: 'computer', link: 'skid', pos: [0.8, 0.3, 0], size: [0.2, 0.15, 0.2] },
  ];
  if (radiatorAreaM2 > 0) {
    components.push({ type: 'radiator', link: 'skid', pos: [0, 1.5, 0], area_m2: radiatorAreaM2 });
  }
  return {
    format: ADF1_FORMAT,
    name: radiatorAreaM2 > 0 ? 'Cooled Smelter' : 'Uncooled Smelter',
    kind: 'structure',
    links: [
      {
        id: 'skid',
        root: true,
        pos: [0, 0.5, 0],
        solids: [{ id: 'frame', material: 'steel', cad: { op: 'shell', thickness: 0.012, target: { op: 'box', size: [2.0, 1.2, 1.6] } } }],
      },
    ],
    components,
  };
}

describe('Material thermal table & component specs (shared/thermal-materials.js)', () => {
  it('validates all 17 MATERIALS entries and component thermal spec tables', () => {
    assert.equal(Object.keys(THERMAL_MATERIALS).length, Object.keys(MATERIALS).length);
    const v = validateThermalMaterials();
    assert.equal(v.ok, true, `validation errors: ${v.errors.join('; ')}`);
    // What a battery and electronics stand is a limit players design to.
    assert.deepEqual([BATTERY_THERMAL.t_min_K, ELECTRONICS_THERMAL.t_min_K, ELECTRONICS_THERMAL.t_max_K], [253, 233, 358]);
    assert.ok(ISRU_THERMAL.smelter.t_throttle_K < ISRU_THERMAL.smelter.t_max_K);
    assert.ok(RADIATOR_DEFAULTS.emissivity >= 0.85);
    assert.ok(HEATER_DEFAULTS.efficiency > 0.9);
  });
});

describe('Mars diurnal lumped-node thermal solver (shared/sim/thermal.js)', () => {
  it('models Jezero (~190-285 K) and Korolev polar cold trap (~150-220 K) over a 24.66h sol', () => {
    const steps = 96; // 15-min samples across 1 full Mars sol (88775 s)
    let jMin = Infinity, jMax = -Infinity, jSkyMin = Infinity, jSkyMax = -Infinity, jHMin = Infinity, jHMax = -Infinity;
    let kMin = Infinity, kMax = -Infinity;

    for (let i = 0; i < steps; i++) {
      const t = REF_MS + (i / steps) * SOL_MS;
      const jez = siteAmbientAt('jezero', t);
      const kor = siteAmbientAt('korolev', t);
      jMin = Math.min(jMin, jez.temp_amb_K);
      jMax = Math.max(jMax, jez.temp_amb_K);
      jSkyMin = Math.min(jSkyMin, jez.temp_sky_K);
      jSkyMax = Math.max(jSkyMax, jez.temp_sky_K);
      jHMin = Math.min(jHMin, jez.h_conv_W_m2K);
      jHMax = Math.max(jHMax, jez.h_conv_W_m2K);
      kMin = Math.min(kMin, kor.temp_amb_K);
      kMax = Math.max(kMax, kor.temp_amb_K);
    }

    assert.ok(jMin >= 182 && jMin <= 200, `Jezero night min ${jMin} K out of ~190 K band`);
    assert.ok(jMax >= 275 && jMax <= 296, `Jezero midday max ${jMax} K out of ~285 K band`);
    assert.ok(jSkyMin >= 132 && jSkyMax <= 178, `Jezero sky sink [${jSkyMin}, ${jSkyMax}] K`);
    assert.ok(jHMin >= 0.7 && jHMax <= 2.6, `Jezero h_conv [${jHMin}, ${jHMax}]`);

    assert.ok(kMin >= 142 && kMin <= 160, `Korolev night min ${kMin} K out of ~150 K band`);
    assert.ok(kMax >= 208 && kMax <= 228, `Korolev midday max ${kMax} K out of ~220 K band`);
    assert.ok(kMin < jMin - 30, 'Korolev night must be substantially colder than Jezero');
    assert.ok(kMax < jMax - 50, 'Korolev midday must be substantially colder than Jezero');
  });

  it('proves uninsulated battery in Korolev requires far more night survival heat than an insulated one over a 24.66h sol', () => {
    const bareModel = extractThermalModel(makeBatteryPodAdf1({ insulated: false, heaterW: 2000 }));
    const insModel = extractThermalModel(makeBatteryPodAdf1({ insulated: true, heaterW: 2000 }));

    assert.equal(bareModel.insulated, false);
    assert.equal(insModel.insulated, true);

    // Simulate full 24.66 h Mars sol at Korolev in 10-minute increments
    const dt_s = 600;
    const nSteps = Math.round(MARS.sol_s / dt_s);
    let tBare = 260, tIns = 260;
    let bareElecJ = 0, insElecJ = 0;

    for (let i = 0; i < nSteps; i++) {
      const amb = siteAmbientAt('korolev', REF_MS + i * dt_s * 1000);
      const sBare = stepThermalNode({ temp_K: tBare, model: bareModel, ambient: amb, dt_s });
      const sIns = stepThermalNode({ temp_K: tIns, model: insModel, ambient: amb, dt_s });
      tBare = sBare.temp_K;
      tIns = sIns.temp_K;
      bareElecJ += sBare.heater_elec_J;
      insElecJ += sIns.heater_elec_J;
    }

    // Both survive above ~250 K with heaters, and bare consumes > 2.5x more survival energy!
    assert.ok(tBare >= 250, `bare pod froze (${tBare} K)`);
    assert.ok(tIns >= 250, `insulated pod froze (${tIns} K)`);
    assert.ok(bareElecJ > insElecJ * 2.5, `expected bare (${(bareElecJ / 1e6).toFixed(2)} MJ) > 2.5x insulated (${(insElecJ / 1e6).toFixed(2)} MJ)`);

    // Unheated battery in Korolev freezes below 253 K and suffers cold efficiency derating
    const unheatedModel = extractThermalModel(makeBatteryPodAdf1({ insulated: false, heaterW: 0 }));
    let tCold = 255;
    let lastCold = null;
    for (let i = 0; i < 48; i++) {
      lastCold = stepThermalNode({ temp_K: tCold, model: unheatedModel, ambient: DESIGN_AMBIENT.korolev_night, dt_s: 600 });
      tCold = lastCold.temp_K;
    }
    assert.ok(tCold < 235, `unheated battery should drop well below 253 K (got ${tCold} K)`);
    assert.ok(lastCold.battery_efficiency < 0.8, `expected cold derating, got ${lastCold.battery_efficiency}`);
    assert.equal(lastCold.status, 'cold_warning');
  });

  it('proves uncooled smelter overheats and throttles while a radiator-cooled smelter runs at steady state', () => {
    const uncooledDesign = makeSmelterPlantAdf1({ radiatorAreaM2: 0 });
    const cooledDesign = makeSmelterPlantAdf1({ radiatorAreaM2: 18 });

    const uncooledModel = extractThermalModel(uncooledDesign);
    const cooledModel = extractThermalModel(cooledDesign);

    // Run both continuously at full smelter waste heat in Jezero midday sun for 4 hours
    let tUncooled = 300, tCooled = 300;
    let stepU = null, stepC = null;
    for (let i = 0; i < 48; i++) {
      stepU = stepThermalNode({
        temp_K: tUncooled,
        model: uncooledModel,
        ambient: DESIGN_AMBIENT.jezero_day,
        dt_s: 300,
        waste_in_W: uncooledModel.nominal_waste_W,
        apply_throttle_to_waste: true,
      });
      stepC = stepThermalNode({
        temp_K: tCooled,
        model: cooledModel,
        ambient: DESIGN_AMBIENT.jezero_day,
        dt_s: 300,
        waste_in_W: cooledModel.nominal_waste_W,
        apply_throttle_to_waste: true,
      });
      tUncooled = stepU.temp_K;
      tCooled = stepC.temp_K;
    }

    assert.ok(tUncooled > uncooledModel.t_throttle_K, `uncooled smelter should exceed throttle temp (${tUncooled} K vs ${uncooledModel.t_throttle_K} K)`);
    assert.ok(stepU.throttle_factor < 0.7, `uncooled smelter should throttle heavily, got ${stepU.throttle_factor}`);
    assert.ok(stepU.status === 'throttled' || stepU.status === 'overtemp');

    assert.ok(tCooled < cooledModel.t_throttle_K, `cooled smelter should stay below throttle temp (${tCooled} K vs ${cooledModel.t_throttle_K} K)`);
    assert.equal(stepC.throttle_factor, 1.0);
    assert.equal(stepC.status, 'nominal');
  });

  it('stays strictly stable without oscillation even with tiny thermal mass and huge dt_s', () => {
    const tinyModel = {
      ...extractThermalModel(makeBatteryPodAdf1({ insulated: false, heaterW: 2000 })),
      thermal_mass_J_per_K: 500, // tiny thermal capacity
    };
    const r1 = stepThermalNode({
      temp_K: 600,
      model: tinyModel,
      ambient: DESIGN_AMBIENT.korolev_night,
      dt_s: 7200,
      waste_in_W: 0,
    });
    assert.ok(Number.isFinite(r1.temp_K) && r1.temp_K >= 245 && r1.temp_K <= 265, `expected smooth equilibrium near setpoint, got ${r1.temp_K}`);
  });

  it('shares proximity waste heat from a nearby reactor/smelter and cuts adjacent night heater draw while conserving energy', () => {
    const roverModel = extractThermalModel(makeBatteryPodAdf1({ insulated: false, heaterW: 1500, hasHeatExchanger: true }));
    const nearProx = computeProximityHeat([
      { id: 'reactor_1', pos: [0, 0], temp_K: 450, waste_out_W: 15000, hull_area_m2: 12, has_heat_exchanger: false },
      { id: 'rover_near', pos: [3, 0], temp_K: 253, waste_out_W: 0, hull_area_m2: roverModel.hull_area_m2, has_heat_exchanger: true },
      { id: 'rover_far', pos: [50, 0], temp_K: 253, waste_out_W: 0, hull_area_m2: roverModel.hull_area_m2, has_heat_exchanger: true },
    ]);

    const qNear = nearProx.get('rover_near');
    const qFar = nearProx.get('rover_far');
    assert.ok(qNear > 500, `expected strong proximity heat capture near reactor, got ${qNear} W`);
    assert.equal(qFar, 0, 'rover 50 m away should receive 0 proximity heat');

    // Verify energy conservation across many close targets
    const crowd = [{ id: 'src', pos: [0, 0], temp_K: 500, waste_out_W: 1000, hull_area_m2: 6, has_heat_exchanger: true }];
    for (let i = 0; i < 20; i++) {
      crowd.push({ id: `t${i}`, pos: [1, 0], temp_K: 220, waste_out_W: 0, hull_area_m2: 4, has_heat_exchanger: true });
    }
    const crowdCaptured = computeProximityHeat(crowd);
    let sumCap = 0;
    for (const [id, q] of crowdCaptured) if (id !== 'src') sumCap += q;
    assert.ok(sumCap <= 800.01, `proximity heat must not exceed 80% of source waste (got ${sumCap} W)`);

    // Simulate 2 hours of Korolev night: near rover needs dramatically less heater draw than far rover
    let tNear = 255, tFar = 255;
    let eNear = 0, eFar = 0;
    for (let i = 0; i < 12; i++) {
      const sn = stepThermalNode({ temp_K: tNear, model: roverModel, ambient: DESIGN_AMBIENT.korolev_night, dt_s: 600, prox_in_W: qNear });
      const sf = stepThermalNode({ temp_K: tFar, model: roverModel, ambient: DESIGN_AMBIENT.korolev_night, dt_s: 600, prox_in_W: 0 });
      tNear = sn.temp_K;
      tFar = sf.temp_K;
      eNear += sn.heater_elec_J;
      eFar += sf.heater_elec_J;
    }
    assert.ok(eNear < eFar * 0.25, `expected nearby reactor to cut night heater draw by >75% (near=${eNear.toFixed(0)} J, far=${eFar.toFixed(0)} J)`);
  });

  it('populates stats.v3.thermal via evaluateAdf1 pipeline stage', async () => {
    registerThermalStage();
    const out = await evaluateAdf1(makeBatteryPodAdf1({ insulated: true, heaterW: 600 }));
    assert.equal(out.ok, true, `unexpected errors: ${out.errors.join('; ')}`);
    const th = out.stats.v3.thermal;
    assert.ok(th);
    assert.equal(th.insulated, true);
    assert.ok(th.night_heater_W_korolev > th.night_heater_W_jezero);
    assert.ok(th.rejection_W_at_max > 0);
    assert.ok(th.max_steady_K > 200);
    assert.ok(Array.isArray(th.warnings));
  });
});
