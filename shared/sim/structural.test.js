import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MARS, STARSHIP } from '../constants.js';
import { ADF1_FORMAT } from '../v3/contract.js';
import { evaluateAdf1 } from '../v3/pipeline.js';
import {
  SHOCK_LOAD_FACTOR,
  MARS_SHOCK_ACCEL_MPS2,
  analyzeStructural,
  computeSectionProperties,
  checkStarshipBayFit,
  registerStructuralStage,
} from './structural.js';

function makeCantileverRig({
  beamSize = [2.0, 0.12, 0.10],
  beamMaterial = 'steel',
  shellThickness = null,
  tipMassSize = [0.4, 0.4, 0.4],
  maxEffort = 2000,
  stowedQ = -90,
  limits = [-100, 90],
} = {}) {
  const beamCad = shellThickness
    ? { op: 'shell', thickness: shellThickness, target: { op: 'box', size: beamSize } }
    : { op: 'box', size: beamSize };

  return {
    format: ADF1_FORMAT,
    name: 'Cantilever Boom Rig',
    kind: 'machine',
    links: [
      {
        id: 'base',
        root: true,
        pos: [0, 0.5, 0],
        solids: [
          { id: 'chassis', material: 'steel', cad: { op: 'box', size: [1.8, 0.5, 1.4] } },
        ],
      },
      {
        id: 'boom',
        solids: [
          { id: 'spar', material: beamMaterial, cad: beamCad },
        ],
      },
    ],
    joints: [
      {
        id: 'j_shoulder',
        type: 'revolute',
        parent: 'base',
        child: 'boom',
        parent_pos: [0.9, 0.15, 0],
        child_pos: [-beamSize[0] / 2, 0, 0],
        axis: [0, 0, 1],
        limits,
        stowed_q: stowedQ,
        actuator: { mode: 'position', power_w: 1500, stiffness: 4000, damping: 120, max_effort: maxEffort },
      },
    ],
    components: [
      { type: 'battery', link: 'boom', pos: [beamSize[0] / 2 - 0.1, 0, 0], size: tipMassSize, chem: 'nmc' },
    ],
  };
}

describe('Structural mechanics & Starship stowing (shared/sim/structural.js)', () => {
  it('computes solid and hollow-shell section moduli accurately', () => {
    const solid = computeSectionProperties([2.0, 0.10, 0.08], 0, { shape: 'box' });
    // Z_weak = b * h^2 / 6 = 0.10 * 0.08^2 / 6
    assert.ok(Math.abs(solid.Z - (0.10 * 0.08 * 0.08) / 6) < 1e-12);
    assert.equal(solid.hollow, false);

    const hollow = computeSectionProperties([2.0, 0.10, 0.08], 0, { shape: 'box', shellThickness: 0.008 });
    assert.equal(hollow.hollow, true);
    assert.ok(hollow.A < solid.A && hollow.A > 0);
    assert.ok(hollow.Z < solid.Z && hollow.Z > 0.3 * solid.Z);

    const tube = computeSectionProperties([2.0, 0.10, 0.10], 0, { shape: 'cylinder', shellThickness: 0.006 });
    const R = 0.05, ri = 0.044;
    const expectedZ = (Math.PI / 4) * (R ** 4 - ri ** 4) / R;
    assert.ok(Math.abs(tube.Z - expectedZ) < 1e-12);
  });

  it('fails an over-stressed thin beam under 2.5g Mars shock while a properly sized beam passes', () => {
    assert.ok(Math.abs(MARS_SHOCK_ACCEL_MPS2 - MARS.g * SHOCK_LOAD_FACTOR) < 1e-9);

    // Thin 1.5 cm x 1.5 cm x 2.0 m steel rod carrying a heavy ~140 kg battery at the 2m tip
    const thinDesign = makeCantileverRig({
      beamSize: [2.0, 0.015, 0.015],
      beamMaterial: 'steel',
      tipMassSize: [0.4, 0.4, 0.4],
      maxEffort: 3000,
    });
    const thinRes = analyzeStructural(thinDesign);
    assert.equal(thinRes.ok, false);
    assert.ok(thinRes.max_stress_ratio > 1.0, `expected stress_ratio > 1, got ${thinRes.max_stress_ratio}`);
    assert.ok(thinRes.min_safety_factor < 1.0);
    assert.ok(thinRes.failed_links.some((l) => l.id === 'boom'), 'boom should be listed in failed_links');

    // Properly sized hollow box spar (0.14 m x 0.12 m, 10 mm wall) easily passes
    const strongDesign = makeCantileverRig({
      beamSize: [2.0, 0.14, 0.12],
      beamMaterial: 'steel',
      shellThickness: 0.01,
      tipMassSize: [0.4, 0.4, 0.4],
      maxEffort: 3000,
    });
    const strongRes = analyzeStructural(strongDesign);
    assert.equal(strongRes.ok, true, `unexpected failures: ${JSON.stringify({ links: strongRes.failed_links, joints: strongRes.failed_joints, stowed: strongRes.stowed_clear })}`);
    assert.ok(strongRes.max_stress_ratio < 1.0);
    assert.ok(strongRes.min_safety_factor > 1.5);
    assert.equal(strongRes.failed_links.length, 0);
    assert.equal(strongRes.failed_joints.length, 0);
  });

  it('flags overloaded joint actuators when static gravity torque exceeds max_effort', () => {
    // Strong 0.18m x 0.18m boom, but weak 50 N·m actuator holding a ~140 kg battery at 2 m lever arm (~1040 N·m required!)
    const weakJointDesign = makeCantileverRig({
      beamSize: [2.0, 0.18, 0.18],
      beamMaterial: 'titanium',
      tipMassSize: [0.4, 0.4, 0.4],
      maxEffort: 50,
    });
    const res = analyzeStructural(weakJointDesign);
    assert.equal(res.ok, false);
    assert.equal(res.failed_links.length, 0);
    assert.equal(res.failed_joints.length, 1);
    assert.equal(res.failed_joints[0].id, 'j_shoulder');
    assert.match(res.failed_joints[0].reason, /actuator_effort_exceeded/);
    assert.ok(res.failed_joints[0].required_static_effort > 50);
  });

  it('validates Starship cargo bay unfolding via stowed_q and catches oversized or self-colliding stowed poses', () => {
    // 1. Wide 10 m solar/crane arms that exceed 8 m bay diameter when deployed,
    //    but fold upright via stowed_q = 85° so they fit inside Starship bay!
    const foldingMast = {
      format: ADF1_FORMAT,
      name: 'Folding Solar Mast',
      kind: 'structure',
      links: [
        { id: 'core', root: true, pos: [0, 1.0, 0], solids: [{ material: 'aluminum', cad: { op: 'shell', thickness: 0.01, target: { op: 'box', size: [2.0, 2.0, 2.0] } } }] },
        { id: 'wing_l', solids: [{ material: 'cfrp', cad: { op: 'shell', thickness: 0.006, target: { op: 'box', size: [4.5, 0.15, 0.4] } } }] },
        { id: 'wing_r', solids: [{ material: 'cfrp', cad: { op: 'shell', thickness: 0.006, target: { op: 'box', size: [4.5, 0.15, 0.4] } } }] },
      ],
      joints: [
        {
          id: 'j_l', type: 'revolute', parent: 'core', child: 'wing_l',
          parent_pos: [-1.0, 0.8, 0], child_pos: [2.25, 0, 0], axis: [0, 0, 1],
          limits: [-90, 90], stowed_q: -88,
          actuator: { mode: 'position', power_w: 500, max_effort: 800 },
        },
        {
          id: 'j_r', type: 'revolute', parent: 'core', child: 'wing_r',
          parent_pos: [1.0, 0.8, 0], child_pos: [-2.25, 0, 0], axis: [0, 0, 1],
          limits: [-90, 90], stowed_q: 88,
          actuator: { mode: 'position', power_w: 500, max_effort: 800 },
        },
      ],
    };

    const foldRes = analyzeStructural(foldingMast);
    const deployedSpanX = foldRes.deployed_bbox.max[0] - foldRes.deployed_bbox.min[0];
    const stowedSpanX = foldRes.stowed_bbox.max[0] - foldRes.stowed_bbox.min[0];
    assert.ok(deployedSpanX > 10, `expected deployed span > 10 m, got ${deployedSpanX}`);
    assert.ok(stowedSpanX < 3.0, `expected folded stowed span < 3 m, got ${stowedSpanX}`);
    assert.equal(foldRes.bay_fits_upright, true);
    assert.equal(foldRes.stowed_clear, true);
    assert.equal(foldRes.ok, true);

    // 2. Oversized rigid structure exceeding Starship bay in every orientation
    const tooWide = {
      format: ADF1_FORMAT,
      name: 'Oversized Dome',
      kind: 'structure',
      links: [
        { id: 'hub', root: true, pos: [0, 4.5, 0], solids: [{ material: 'aluminum', cad: { op: 'box', size: [9.5, 9.0, 9.5] } }] },
      ],
    };
    const wideRes = analyzeStructural(tooWide);
    assert.equal(wideRes.bay_fits, false);
    assert.equal(wideRes.stowed_clear, false);
    assert.equal(wideRes.ok, false);
    assert.equal(checkStarshipBayFit(wideRes.stowed_bbox, 1000, STARSHIP).fits, false);

    // 3. Stowed self-overlap collision: two non-adjacent booms fold straight into each other at center
    const colliding = {
      format: ADF1_FORMAT,
      name: 'Self Colliding Arms',
      kind: 'machine',
      links: [
        { id: 'core', root: true, pos: [0, 0.5, 0], solids: [{ material: 'steel', cad: { op: 'box', size: [1.0, 0.5, 1.0] } }] },
        { id: 'arm_a', solids: [{ material: 'steel', cad: { op: 'box', size: [1.4, 0.2, 0.2] } }] },
        { id: 'arm_b', solids: [{ material: 'steel', cad: { op: 'box', size: [1.4, 0.2, 0.2] } }] },
      ],
      joints: [
        {
          id: 'j_a', type: 'revolute', parent: 'core', child: 'arm_a',
          parent_pos: [-0.5, 0.5, 0], child_pos: [0.7, 0, 0], axis: [0, 0, 1],
          limits: [-180, 180], stowed_q: 180, // folds inward across +X right into arm_b
          actuator: { mode: 'position', power_w: 500, max_effort: 600 },
        },
        {
          id: 'j_b', type: 'revolute', parent: 'core', child: 'arm_b',
          parent_pos: [0.5, 0.5, 0], child_pos: [-0.7, 0, 0], axis: [0, 0, 1],
          limits: [-180, 180], stowed_q: -180, // folds inward across -X right into arm_a
          actuator: { mode: 'position', power_w: 500, max_effort: 600 },
        },
      ],
    };
    const colRes = analyzeStructural(colliding);
    assert.equal(colRes.stowed_clear, false);
    assert.ok(colRes.stowed_collisions.length > 0);
    assert.equal(colRes.ok, false);
  });

  it('integrates with evaluateAdf1 pipeline stage populating stats.v3.structural', async () => {
    registerStructuralStage();
    const okDesign = makeCantileverRig({
      beamSize: [1.6, 0.14, 0.12],
      beamMaterial: 'steel',
      shellThickness: 0.01,
      tipMassSize: [0.3, 0.3, 0.3],
      maxEffort: 2500,
    });
    const out = await evaluateAdf1(okDesign);
    assert.equal(out.ok, true, `unexpected errors: ${out.errors.join('; ')}`);
    assert.ok(out.stats.v3.structural);
    assert.equal(out.stats.v3.structural.ok, true);
    assert.equal(out.stats.v3.structural.stowed_clear, true);
    assert.ok(out.stats.v3.structural.min_safety_factor > 1.0);
  });
});
