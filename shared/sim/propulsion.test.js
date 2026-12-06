import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ADF1_FORMAT, validateAdf1Structure } from '../v3/contract.js';
import { evaluateAdf1, registeredV3Stages } from '../v3/pipeline.js';
import {
  G0,
  G_MARS,
  JEZERO_KOROLEV_DISTANCE_KM,
  METHALOX,
  R_MARS_KM,
  computeBoiloff,
  evaluatePropulsion,
  marsGeodesicDistanceM,
  matchedMethalox,
  maxBallisticRangeKm,
  planFlightTrajectory,
  propellantForDeltaV,
  requiredFlightDeltaV,
  sampleFlightAt,
  siteDistanceAndHeading,
  splitMethaloxMass,
  tsiolkovskyDeltaV,
} from './propulsion.js';

function makeInterSiteFlyerAdf1({
  thrust_n = 110_000,
  isp_s = 355,
  lox_radius = 0.98,
  lox_height = 3.2,
  ch4_radius = 0.92,
  ch4_height = 2.8,
  leg_radius = 0.08,
  leg_height = 2.2,
  leg_count = 4,
  cargo_size = [1.8, 1.4, 1.8],
  cargo_capacity_kg = 2000,
  insulated = true,
} = {}) {
  const components = [
    { id: 'main_engine', type: 'thruster', link: 'body', pos: [0, -1.8, 0], thrust_n, isp_s, radius: 0.45, height: 0.9 },
    { id: 'lox_tank', type: 'tank', link: 'body', pos: [0, 0.2, 0], fluid: 'oxygen', material: 'aluminum', radius: lox_radius, height: lox_height, ...(insulated && { emissivity: 0.05 }) },
    { id: 'ch4_tank', type: 'tank', link: 'body', pos: [0, -0.8, 0], fluid: 'methane', material: 'aluminum', radius: ch4_radius, height: ch4_height, ...(insulated && { emissivity: 0.05 }) },
    { id: 'bay_main', type: 'cargo_bay', link: 'body', pos: [0, 1.6, 0], size: cargo_size, capacity_kg: cargo_capacity_kg, material: 'aluminum' },
  ];
  for (let i = 0; i < leg_count; i++) {
    const angle = (i / Math.max(1, leg_count)) * Math.PI * 2;
    components.push({
      id: `leg_${i}`,
      type: 'landing_leg',
      link: 'body',
      pos: [Math.cos(angle) * 1.4, -1.6, Math.sin(angle) * 1.4],
      material: 'titanium',
      radius: leg_radius,
      height: leg_height,
    });
  }
  return {
    format: ADF1_FORMAT,
    name: 'Redwing Inter-Site Hopper',
    kind: 'flyer',
    links: [
      {
        id: 'body',
        root: true,
        pos: [0, 2.0, 0],
        solids: [
          {
            id: 'airframe',
            material: 'aluminum',
            cad: { op: 'box', size: [1.4, 0.25, 1.4] },
          },
          ...(insulated ? [{
            id: 'mli_wrap',
            material: 'insulation',
            cad: { op: 'box', size: [0.5, 0.5, 0.05] },
          }] : []),
        ],
      },
    ],
    joints: [],
    components,
  };
}

describe('Methalox propulsion first-principles physics (shared/sim/propulsion.js)', () => {
  it('computes exact Jezero <-> Korolev geodesic distance (~4,200 km) and Mars suborbital delta-v (3.0-3.6 km/s)', () => {
    // Jezero (18.44 N, 77.45 E) <-> Korolev (72.77 N, 164.58 E) on R_mars = 3,389.5 km
    assert.ok(JEZERO_KOROLEV_DISTANCE_KM > 4150 && JEZERO_KOROLEV_DISTANCE_KM < 4300,
      `expected ~4,234 km, got ${JEZERO_KOROLEV_DISTANCE_KM.toFixed(2)} km`);
    assert.ok(Math.abs(JEZERO_KOROLEV_DISTANCE_KM - 4233.77) < 1.0);

    // Same-site local hop distance is exact Euclidean
    const local = siteDistanceAndHeading('jezero', [0, 0], 'jezero', [3000, 4000]);
    assert.ok(Math.abs(local.distance_m - 5000) < 1e-9);
    assert.ok(Math.abs(local.distance_km - 5) < 1e-12);

    // Suborbital delta-v for Jezero <-> Korolev (including gravity, drag, and 150 m/s landing reserve)
    const dv = requiredFlightDeltaV(JEZERO_KOROLEV_DISTANCE_KM * 1000, 1.8);
    assert.ok(dv.delta_v_mps >= 3000 && dv.delta_v_mps <= 3600,
      `expected Jezero<->Korolev delta-v in [3000, 3600] m/s, got ${dv.delta_v_mps.toFixed(1)} m/s`);
    assert.equal(dv.landing_reserve_mps, 150);
    assert.ok(dv.gravity_loss_mps > 100);
    assert.ok(dv.arc.apex_altitude_m > 600_000 && dv.arc.apex_altitude_m < 750_000);

    // Higher TWR reduces ascent gravity loss
    const dvLowTwr = requiredFlightDeltaV(JEZERO_KOROLEV_DISTANCE_KM * 1000, 1.3);
    const dvHighTwr = requiredFlightDeltaV(JEZERO_KOROLEV_DISTANCE_KM * 1000, 3.0);
    assert.ok(dvHighTwr.gravity_loss_mps < dvLowTwr.gravity_loss_mps);

    // Antipodal check: half circumference = pi * R_mars
    const anti = marsGeodesicDistanceM(0, 0, 0, 180) / 1000;
    assert.ok(Math.abs(anti - Math.PI * R_MARS_KM) < 1e-6);
  });

  it('enforces exact Tsiolkovsky equation and O/F = 3.5 LOX:CH4 mixture ratio', () => {
    const wet = 15_000;
    const dry = 5_000;
    const isp = 350;
    const expected = isp * G0 * Math.log(wet / dry);
    const actual = tsiolkovskyDeltaV(wet, dry, isp);
    assert.ok(Math.abs(actual - expected) < 1e-10);

    // Inverse propellant burn matches Tsiolkovsky identically
    const burn = propellantForDeltaV(wet, expected, isp);
    assert.ok(Math.abs(burn - (wet - dry)) < 1e-9);

    // Strict O/F = 3.5 mass split
    const split = splitMethaloxMass(burn);
    assert.ok(Math.abs(split.lox_kg + split.ch4_kg - burn) < 1e-9);
    assert.ok(Math.abs(split.lox_kg / split.ch4_kg - 3.5) < 1e-12);

    // Unmatched propellant leaves excess as dead mass
    const match = matchedMethalox(7000, 1000); // 1000 kg CH4 only pairs with 3500 kg LOX
    assert.equal(match.usable_ch4_kg, 1000);
    assert.equal(match.usable_lox_kg, 3500);
    assert.equal(match.usable_propellant_kg, 4500);
    assert.equal(match.unmatched_lox_kg, 3500);
    assert.equal(match.unmatched_ch4_kg, 0);
  });

  it('evaluates adf/1 flyer designs via the registered V3 propulsion stage with no free thrust or cheat Isp', async () => {
    assert.ok(registeredV3Stages().includes('propulsion'));

    const flyer = makeInterSiteFlyerAdf1();
    assert.equal(validateAdf1Structure(flyer).ok, true);

    const res = await evaluateAdf1(flyer);
    assert.equal(res.ok, true, `unexpected errors: ${res.errors.join('; ')}`);
    const p = res.stats.v3.propulsion;
    assert.ok(p && p.has_propulsion);
    assert.equal(p.of_ratio, 3.5);
    assert.equal(p.thrust_n, 110_000);
    assert.equal(p.isp_s, 355);
    assert.ok(p.engine_mass_kg > 150, 'engine mass must scale from thrust (no free thrust)');
    assert.ok(p.landing_leg_mass_kg > 50);
    assert.ok(p.tank_dry_mass_kg > 200);
    assert.ok(p.cargo_capacity_kg === 2000);
    assert.ok(p.takeoff_twr >= METHALOX.min_takeoff_twr);
    assert.equal(p.can_liftoff, true);
    assert.equal(p.landing_ok, true);
    assert.ok(p.max_range_km >= JEZERO_KOROLEV_DISTANCE_KM,
      `expected flyer to reach Korolev (${JEZERO_KOROLEV_DISTANCE_KM.toFixed(0)} km), got ${p.max_range_km.toFixed(0)} km`);
    assert.equal(p.can_reach_korolev, true);
    assert.ok(Math.abs(res.stats.mass_kg - p.dry_mass_kg) < 1e-6);

    // Author cheat Isp > 380 s is rejected with an error and capped at 380 s
    const cheat = makeInterSiteFlyerAdf1({ isp_s: 900 });
    const cheatRes = await evaluateAdf1(cheat);
    assert.equal(cheatRes.ok, false);
    assert.match(cheatRes.errors.join('\n'), /exceeds physical methalox ceiling/);
    assert.equal(cheatRes.stats.v3.propulsion.isp_s, METHALOX.max_isp_s);

    // Undersized toothpick landing legs fail landing shock limit at 3 m/s on 0.38 g
    const weakLegs = makeInterSiteFlyerAdf1({ leg_radius: 0.012, leg_height: 2.5 });
    const weakRes = await evaluateAdf1(weakLegs);
    assert.equal(weakRes.stats.v3.propulsion.landing_ok, false);
  });

  it('refuses takeoff when Mars TWR < 1.25 and when propellant is insufficient', () => {
    // Mars weight of 15,000 kg is 55,815 N; 60,000 N thrust gives TWR = 1.075 < 1.25 -> refused
    const lowTwr = planFlightTrajectory({
      fromSite: 'jezero',
      fromPos: [0, 0],
      toSite: 'jezero',
      toPos: [5000, 0],
      dryMassKg: 5000,
      cargoKg: 1000,
      loxKg: 7000,
      ch4Kg: 2000,
      thrustN: 60_000,
      ispS: 350,
    });
    assert.equal(lowTwr.ok, false);
    assert.equal(lowTwr.reason, 'insufficient_twr');
    assert.ok(lowTwr.takeoff_twr < 1.25);

    // Insufficient propellant for Jezero -> Korolev refused cleanly
    const lowFuel = planFlightTrajectory({
      fromSite: 'jezero',
      fromPos: [0, 0],
      toSite: 'korolev',
      toPos: [0, 0],
      dryMassKg: 3500,
      cargoKg: 500,
      loxKg: 700,
      ch4Kg: 200,
      thrustN: 100_000,
      ispS: 355,
    });
    assert.equal(lowFuel.ok, false);
    assert.equal(lowFuel.reason, 'insufficient_propellant');
    assert.ok(lowFuel.burn_lox_kg > 700);
    assert.ok(Math.abs(lowFuel.burn_lox_kg / lowFuel.burn_ch4_kg - 3.5) < 1e-12);
  });

  it('plans closed-form ballistic arcs with ascent, coast, and landing phases', () => {
    const plan = planFlightTrajectory({
      fromSite: 'jezero',
      fromPos: [0, 0],
      toSite: 'korolev',
      toPos: [100, -200],
      dryMassKg: 3000,
      cargoKg: 1000,
      loxKg: 8500,
      ch4Kg: 2500,
      thrustN: 120_000,
      ispS: 355,
    });
    assert.equal(plan.ok, true);
    assert.ok(plan.distance_km > 4200 && plan.distance_km < 4260);
    assert.ok(plan.delta_v_mps >= 3000 && plan.delta_v_mps <= 3600);
    assert.ok(Math.abs(plan.burn_lox_kg / plan.burn_ch4_kg - 3.5) < 1e-12);
    assert.ok(plan.takeoff_twr >= 1.25);
    assert.ok(plan.landing_twr > plan.takeoff_twr);
    assert.ok(plan.apex_altitude_km > 600);
    assert.ok(plan.trajectory_samples.length >= 20);

    // Check phases & plume throttle across trajectory
    const start = sampleFlightAt(plan, 1);
    const mid = sampleFlightAt(plan, plan.flight_time_s * 0.5);
    const end = sampleFlightAt(plan, plan.flight_time_s);
    assert.equal(start.phase, 'ascent');
    assert.ok(start.plume_throttle > 0.5);
    assert.equal(mid.phase, 'coast');
    assert.equal(mid.plume_throttle, 0);
    assert.ok(Math.abs(mid.altitude_m - plan.apex_altitude_m) < 1e-3);
    assert.equal(end.phase, 'landing');
    assert.equal(end.altitude_m, 0);
    assert.equal(end.plume_throttle, 0);

    // Check maxBallisticRangeKm consistency with requiredFlightDeltaV
    const maxKm = maxBallisticRangeKm(plan.delta_v_mps, plan.takeoff_twr);
    assert.ok(Math.abs(maxKm - plan.distance_km) < 1.0);
  });

  it('models Mars cryogenic boil-off with exact mass conservation and insulation reduction', () => {
    const unins = computeBoiloff({ loxKg: 3500, ch4Kg: 1000, dtS: 88775.244, ambientTempK: 210, insulated: false });
    const ins = computeBoiloff({ loxKg: 3500, ch4Kg: 1000, dtS: 88775.244, ambientTempK: 210, insulated: true });

    // Exact mass conservation
    assert.ok(Math.abs(unins.lox_lost_kg + unins.remaining_lox_kg - 3500) < 1e-9);
    assert.ok(Math.abs(unins.ch4_lost_kg + unins.remaining_ch4_kg - 1000) < 1e-9);
    assert.ok(Math.abs(ins.lox_lost_kg + ins.remaining_lox_kg - 3500) < 1e-9);
    assert.ok(Math.abs(ins.ch4_lost_kg + ins.remaining_ch4_kg - 1000) < 1e-9);

    // Uninsulated tanks boil off much faster than insulated tanks, and LOX boils off faster than CH4
    assert.ok(unins.lox_lost_kg > ins.lox_lost_kg * 20);
    assert.ok(unins.lox_rate_per_sol > unins.ch4_rate_per_sol);

    // Below LOX boiling point (90.2 K) -> zero boil-off
    const cold = computeBoiloff({ loxKg: 3500, ch4Kg: 1000, dtS: 88775.244, ambientTempK: 85, insulated: false });
    assert.equal(cold.lox_lost_kg, 0);
    assert.equal(cold.ch4_lost_kg, 0);
  });

  it('supports legacy adf/0 propellant tanks in evaluatePropulsion', () => {
    const adf0 = {
      format: 'adf/0',
      name: 'Legacy Tank Rig',
      parts: [
        { type: 'tank', radius: 0.8, height: 2.5, contents: 'oxygen', material: 'aluminum' },
        { type: 'tank', radius: 0.8, height: 2.5, contents: 'methane', material: 'aluminum' },
      ],
    };
    const p = evaluatePropulsion(adf0, { mass_kg: 1000 });
    assert.equal(p.tank_count, 2);
    assert.ok(p.lox_capacity_kg > 4000);
    assert.ok(p.ch4_capacity_kg > 1500);
    assert.ok(p.usable_propellant_kg > 0);
  });
});
