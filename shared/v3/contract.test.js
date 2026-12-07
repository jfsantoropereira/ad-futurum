import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADF1_FORMAT,
  ADF1_LIMITS,
  ADF_TO_ZUP,
  ZUP_TO_ADF,
  DEG_TO_RAD,
  adfVecToZUp,
  zUpVecToAdf,
  adfQuatToZUp,
  zUpQuatToAdf,
  eulerDegToQuatWxyz,
  isAdf1,
  resolveAdf1Params,
  jointToSI,
  actuatorMassKg,
  actuatedJoints,
  validateAdf1Structure,
  emptyV3StatsExtensions,
} from './contract.js';
import {
  CTRL_FRAME_BYTES,
  PHYSICS_DEFAULTS,
  WORKER_PROTOCOL_VERSION,
  clampActuatorEffort,
  actuatorHoldLossW,
  integrateActuatorEnergy_J,
  telescopingDelta_mJ,
  encodeControlFrame,
  decodeControlFrame,
  validateCheckpointReceipt,
  validateCheckpointSequence,
  makeReplayEnvelope,
} from './worker-protocol.js';
import {
  evaluateAdf1,
  registerV3Stage,
  unregisterV3Stage,
} from './pipeline.js';
import { THERMAL_MATERIALS, thermalPropsFor } from '../thermal-materials.js';
import { MATERIALS } from '../materials.js';

function sampleRoverAdf1() {
  return {
    format: ADF1_FORMAT,
    name: 'Mole 2 Articulated',
    kind: 'vehicle',
    params: { wheel_r: 0.4, track_half: 0.85, wheel_w: 0.3 },
    links: [
      {
        id: 'chassis',
        root: true,
        pos: [0, 0.75, 0],
        rot: [0, 0, 0],
        collision: { mode: 'subsolids' },
        solids: [
          {
            id: 'frame',
            material: 'aluminum',
            color: '#d9d6cf',
            cad: {
              op: 'shell',
              thickness: 0.008,
              target: {
                op: 'extrude',
                plane: 'XZ',
                depth: 0.24,
                sketch: { kind: 'rounded_rect', size: [2.2, 1.1], radius: 0.04 },
              },
            },
          },
        ],
      },
      {
        id: 'wheel_fl',
        collision: { mode: 'primitive' },
        solids: [
          {
            id: 'rim',
            material: 'aluminum',
            cad: { op: 'cylinder', radius: '$wheel_r', height: '$wheel_w' },
          },
        ],
      },
      {
        id: 'arm_boom',
        collision: { mode: 'subsolids' },
        solids: [
          {
            id: 'boom_beam',
            material: 'steel',
            cad: { op: 'box', size: [1.2, 0.12, 0.12] },
          },
        ],
      },
    ],
    joints: [
      {
        id: 'j_wheel_fl',
        type: 'continuous',
        parent: 'chassis',
        child: 'wheel_fl',
        parent_pos: [0.9, -0.35, '$track_half'],
        parent_rot: [0, 0, 0],
        child_pos: [0, 0, 0],
        child_rot: [0, 0, 0],
        axis: [0, 0, 1],
        stowed_q: 0,
        actuator: { mode: 'velocity', power_w: 1500, damping: 120, max_effort: 2500 },
      },
      {
        id: 'j_arm_pitch',
        type: 'revolute',
        parent: 'chassis',
        child: 'arm_boom',
        parent_pos: [1.0, 0.2, 0],
        axis: [0, 0, 1],
        limits: [-45, 90],
        stowed_q: -30,
        actuator: { mode: 'position', power_w: 800, stiffness: 5000, damping: 180, max_effort: 1200 },
      },
    ],
    components: [
      { type: 'battery', link: 'chassis', pos: [0.3, 0.1, 0], size: [1.0, 0.2, 0.8], chem: 'nmc' },
      { type: 'computer', link: 'chassis', pos: [0.9, 0.1, 0], size: [0.2, 0.15, 0.4] },
      { type: 'starlink', link: 'chassis', pos: [-0.4, 0.6, 0], size: [0.59, 0.38] },
      { type: 'radiator', link: 'chassis', pos: [-0.8, 0.4, 0], size: [1.0, 0.04, 0.8] },
      { type: 'wheel_drive', link: 'wheel_fl', joint: 'j_wheel_fl', radius: '$wheel_r', width: '$wheel_w' },
    ],
  };
}

describe('V3 adf/1 design contract (H1, H2, M1-M4, M7)', () => {
  it('resolves $params and validates an articulated CAD rover design', () => {
    const design = sampleRoverAdf1();
    assert.equal(isAdf1(design), true);
    assert.equal(isAdf1({ format: 'adf/0', parts: [] }), false);
    const res = validateAdf1Structure(design);
    assert.equal(res.ok, true, `unexpected errors: ${res.errors.join('; ')}`);
    assert.equal(res.resolved.links[1].solids[0].cad.radius, 0.4);
    assert.equal(res.resolved.joints[0].parent_pos[2], 0.85);
    assert.equal(res.resolved.components[4].radius, 0.4);
    assert.equal(actuatedJoints(res.resolved).length, 2);

    // Unknown $param rejected
    const badParam = sampleRoverAdf1();
    badParam.links[1].solids[0].cad.radius = '$missing_param';
    const bp = resolveAdf1Params(badParam);
    assert.equal(bp.ok, false);
    assert.match(bp.errors.join('\n'), /unknown parameter/);
  });

  it('freezes coordinate transforms (ADF Y-up <-> Z-up) and jointToSI conversions (H1)', () => {
    assert.deepEqual(adfVecToZUp([1, 2, 3]), [1, -3, 2]);
    assert.deepEqual(zUpVecToAdf(adfVecToZUp([1, 2, 3])), [1, 2, 3]);
    assert.deepEqual(zUpQuatToAdf(adfQuatToZUp([1, 0, 0, 0])), [1, 0, 0, 0]);
    assert.deepEqual(adfQuatToZUp([1, 0, 0, 0]), [1, 0, 0, 0]);
    assert.ok(Math.abs(ADF_TO_ZUP.quat_wxyz[0] - Math.SQRT1_2) < 1e-12);
    assert.ok(Math.abs(ZUP_TO_ADF.quat_wxyz[1] + Math.SQRT1_2) < 1e-12);

    const q90y = eulerDegToQuatWxyz([0, 90, 0]);
    assert.ok(Math.abs(q90y[0] - Math.SQRT1_2) < 1e-12);
    assert.ok(Math.abs(q90y[2] - Math.SQRT1_2) < 1e-12);

    const res = validateAdf1Structure(sampleRoverAdf1());
    const armSI = jointToSI(res.resolved.joints[1]);
    assert.ok(Math.abs(armSI.limits_si[0] - (-45 * DEG_TO_RAD)) < 1e-12);
    assert.ok(Math.abs(armSI.limits_si[1] - (90 * DEG_TO_RAD)) < 1e-12);
    assert.ok(Math.abs(armSI.stowed_q_si - (-30 * DEG_TO_RAD)) < 1e-12);
    assert.ok(Math.abs(armSI.usd_drive.stiffness_usd - 5000 * DEG_TO_RAD) < 1e-12);
    assert.ok(Math.abs(armSI.usd_drive.damping_usd - 180 * DEG_TO_RAD) < 1e-12);
    assert.deepEqual(armSI.usd_drive.limits_deg, [-45, 90]);
    assert.ok(armSI.actuator_si.mass_kg > 800 / 1500);
  });

  it('enforces strict allowlists, joint rules, actuator cap, and M7 type separation', () => {
    // Rejects mirror/array/stowed/unknown keys (M2)
    const withMirror = sampleRoverAdf1();
    withMirror.links[1].mirror = 'z';
    withMirror.links[0].stowed = { pos: [0, 0, 0] };
    const mRes = validateAdf1Structure(withMirror);
    assert.equal(mRes.ok, false);
    assert.match(mRes.errors.join('\n'), /disallowed field "mirror"/);
    assert.match(mRes.errors.join('\n'), /disallowed field "stowed"/);

    // Rejects kind='hopper' (renamed to 'flyer') and legacy superseded types (M7)
    const oldKinds = sampleRoverAdf1();
    oldKinds.kind = 'hopper';
    oldKinds.components.push({ type: 'wheel', link: 'wheel_fl' });
    const kRes = validateAdf1Structure(oldKinds);
    assert.equal(kRes.ok, false);
    assert.match(kRes.errors.join('\n'), /unknown design kind "hopper"/);
    assert.match(kRes.errors.join('\n'), /disallowed component type "wheel"/);

    // Accepts kind='flyer'
    const flyer = sampleRoverAdf1();
    flyer.kind = 'flyer';
    assert.equal(validateAdf1Structure(flyer).ok, true);

    // Strict joint rules (M4): revolute needs limits, stowed_q inside limits, continuous forbids limits, fixed forbids actuator
    const badJoints = sampleRoverAdf1();
    badJoints.joints[0].limits = [-10, 10]; // continuous forbids limits
    badJoints.joints[1].stowed_q = 120;     // outside [-45, 90]
    const bjRes = validateAdf1Structure(badJoints);
    assert.equal(bjRes.ok, false);
    assert.match(bjRes.errors.join('\n'), /forbidden on continuous/);
    assert.match(bjRes.errors.join('\n'), /outside limits/);

    // Actuator cap > 16 rejected (M3)
    const tooMany = sampleRoverAdf1();
    for (let i = 0; i < 16; i++) {
      tooMany.links.push({ id: `l_${i}`, solids: [{ material: 'steel', cad: { op: 'box', size: [0.1, 0.1, 0.1] } }] });
      tooMany.joints.push({
        id: `j_${i}`, type: 'continuous', parent: 'chassis', child: `l_${i}`, axis: [0, 1, 0],
        actuator: { mode: 'velocity', power_w: 100 },
      });
    }
    const tmRes = validateAdf1Structure(tooMany);
    assert.equal(tmRes.ok, false);
    assert.match(tmRes.errors.join('\n'), /max_actuators/);
  });

  it('rejects missing root, disconnected links, cyclic joints, and deep CAD trees', () => {
    const noRoot = sampleRoverAdf1();
    delete noRoot.links[0].root;
    assert.equal(validateAdf1Structure(noRoot).ok, false);

    const disconnected = sampleRoverAdf1();
    disconnected.links.push({
      id: 'orphan_arm',
      solids: [{ material: 'steel', cad: { op: 'box', size: [0.5, 0.1, 0.1] } }],
    });
    assert.match(validateAdf1Structure(disconnected).errors.join('\n'), /disconnected/);

    const cyclic = sampleRoverAdf1();
    cyclic.links.push(
      { id: 'arm_a', solids: [{ material: 'steel', cad: { op: 'box', size: [0.5, 0.1, 0.1] } }] },
      { id: 'arm_b', solids: [{ material: 'steel', cad: { op: 'box', size: [0.5, 0.1, 0.1] } }] },
    );
    cyclic.joints.push(
      { id: 'j_ab', type: 'revolute', parent: 'arm_a', child: 'arm_b', axis: [0, 1, 0], limits: [-10, 10] },
      { id: 'j_ba', type: 'revolute', parent: 'arm_b', child: 'arm_a', axis: [0, 1, 0], limits: [-10, 10] },
    );
    assert.match(validateAdf1Structure(cyclic).errors.join('\n'), /cycle/);

    const deep = sampleRoverAdf1();
    let node = { op: 'box', size: [1, 1, 1] };
    for (let i = 0; i <= ADF1_LIMITS.max_cad_depth + 2; i++) {
      node = { op: 'transform', pos: [0, 0, 0], target: node };
    }
    deep.links[0].solids[0].cad = node;
    assert.match(validateAdf1Structure(deep).errors.join('\n'), /depth/);
  });

  it('evaluates adf/1 through the staged pipeline and covers every material in thermal-materials.js (M5)', async () => {
    for (const mat of Object.keys(MATERIALS)) {
      const tp = thermalPropsFor(mat);
      assert.ok(tp && tp.k_W_mK > 0 && tp.cp_J_kgK > 0, `missing thermal props for ${mat}`);
    }
    assert.equal(Object.keys(THERMAL_MATERIALS).length, Object.keys(MATERIALS).length);

    registerV3Stage('thermal', () => ({ slot: { radiator_area_m2: 0.8, night_heater_W: 40 } }));
    try {
      const out = await evaluateAdf1(sampleRoverAdf1());
      assert.equal(out.ok, true);
      assert.ok(out.stats.mass_kg > 0);
      assert.ok(out.stats.battery_Wh > 0);
      assert.equal(out.stats.drive_W, 2300);
      assert.equal(out.stats.v3.links_physics.length, 3);
      assert.equal(out.stats.v3.thermal.night_heater_W, 40);
    } finally {
      unregisterV3Stage('thermal');
    }

    const ext = emptyV3StatsExtensions();
    assert.deepEqual(Object.keys(ext).sort(), [
      'exports', 'format', 'links_physics', 'propulsion', 'structural', 'thermal',
    ]);
  });
});

describe('V3 physics worker & ML control protocol (H2, H3, H4, M3)', () => {
  it('enforces power & torque clamping and derives actuator mass & stall hold loss (H2)', () => {
    // 100 W motor at 5 rad/s cannot exceed 20 N·m even if max_effort is 500
    assert.equal(clampActuatorEffort({ tau: 100, v: 5, power_w: 100, max_effort: 500 }), 20);
    assert.equal(clampActuatorEffort({ tau: -900, v: 0, power_w: 100, max_effort: 500 }), -500);

    // 1 W motor claiming 1000 N·m pays heavy mass penalty (1000/15 = 66.7 kg)
    const mass = actuatorMassKg({ power_w: 1, max_effort: 1000 }, 'revolute');
    assert.ok(mass > 66);

    // Full stall torque draws (1 - eta) * power_w copper loss
    const stallW = actuatorHoldLossW({ tau_eff: 500, power_w: 1000, max_effort: 500, efficiency: 0.9 });
    assert.ok(Math.abs(stallW - 100) < 1e-12);
    assert.equal(PHYSICS_DEFAULTS.integrator, 'implicitfast');
  });

  it('integrates servo actuator energy with exact damping correction and telescopes with zero drift (H2, H4)', () => {
    const dt = PHYSICS_DEFAULTS.dt_s;
    const r = integrateActuatorEnergy_J({
      tau_act: 550,
      kv: 50,
      v_prev: 0,
      v_next: 1,
      dt,
      efficiency: 0.9,
      hold_loss_W: 0,
    });
    assert.ok(Math.abs(r.tau_eff - 500) < 1e-12);
    assert.ok(Math.abs(r.mech_J - 1.0) < 1e-12);
    assert.ok(Math.abs(r.elec_draw_J - (r.mech_J + r.waste_heat_J)) < 1e-12);

    // Telescoping test (H4): 0.05 W actuator over 10,000 substeps (40 seconds = 2.0 J = 2000 mJ).
    // Per-substep rounding would lose 100% (0.2 mJ/step -> 0); telescoping sums to EXACTLY 2000 mJ.
    let cum_J = 0;
    let settled_mJ = 0;
    for (let ck = 0; ck < 40; ck++) {
      const start_J = cum_J;
      for (let step = 0; step < 250; step++) {
        cum_J += 0.05 * dt; // 0.0002 J per substep
      }
      settled_mJ += telescopingDelta_mJ(start_J, cum_J);
    }
    assert.equal(settled_mJ, 2000);
  });

  it('dissipates braking negative work as waste heat without printing electrical energy', () => {
    const r = integrateActuatorEnergy_J({
      tau_act: -200,
      kv: 0,
      v_prev: 2,
      v_next: 1,
      dt: 0.004,
      efficiency: 0.9,
      hold_loss_W: 10,
    });
    assert.ok(r.mech_J < 0);
    assert.ok(Math.abs(r.elec_draw_J - 0.04) < 1e-12);
    assert.ok(Math.abs(r.waste_heat_J - (0.04 + Math.abs(r.mech_J))) < 1e-12);
  });

  it('round-trips versioned 88-byte binary external ML control frames and caps effective TTL (M3)', () => {
    const ctrl = [1.5, -0.25, 0, 3.75, 42.125];
    const encoded = encodeControlFrame({
      seq: 9012,
      client_ts_ms: 1796585000123,
      robot_slot: 3,
      ttl_ms: 500, // exceeds deadman_ms (100)
      ctrl,
      emergency_stop: true,
    });
    assert.equal(encoded.byteLength, CTRL_FRAME_BYTES);
    assert.equal(encoded[20], WORKER_PROTOCOL_VERSION);
    const decoded = decodeControlFrame(encoded);
    assert.equal(decoded.version, WORKER_PROTOCOL_VERSION);
    assert.equal(decoded.seq, 9012);
    assert.equal(decoded.ttl_ms, 500);
    assert.equal(decoded.effective_ttl_ms, PHYSICS_DEFAULTS.deadman_ms);
    assert.equal(decoded.emergency_stop, true);
    assert.equal(decoded.actuator_count, ctrl.length);
    ctrl.forEach((v, i) => assert.ok(Math.abs(decoded.ctrl[i] - v) < 1e-5));

    // Reject unknown protocol version
    const badVer = encoded.slice();
    badVer[20] = 99;
    assert.throws(() => decodeControlFrame(badVer), /Unsupported control frame version/);
  });

  it('validates full checkpoint receipts, idempotent chaining, and replay envelopes (H3)', () => {
    const r1 = {
      type: 'bubble_checkpoint',
      bubble_id: 'jezero-b1',
      arch: 'arm64',
      model_hash: 'sha256:model1',
      tick_start: 1000,
      tick_end: 1050,
      t_start_ms: 1796585000000,
      t_end_ms: 1796585001000,
      initial_state_hash: 'sha256:aaa',
      final_state_hash: 'sha256:bbb',
      voxel_edits: [{ op: 'dig', spec: { shape: 'box', min: [0, -1, 0], max: [0.5, 0, 0.5] } }],
      machines: [
        {
          id: 'land-abc-1',
          elec_draw_mJ: 45200,
          waste_heat_mJ: 5022,
          root_pos: [1850.2, 1.1, -4250.4],
          root_quat: [1, 0, 0, 0],
          joint_q: [0.1, -0.5],
          status: 'ok',
          payload: { soil_kg: 12.5 },
        },
      ],
    };
    assert.equal(validateCheckpointReceipt(r1).ok, true);

    const r2 = {
      ...r1,
      tick_start: 1050,
      tick_end: 1100,
      t_start_ms: 1796585001000,
      t_end_ms: 1796585002000,
      initial_state_hash: 'sha256:bbb',
      final_state_hash: 'sha256:ccc',
    };
    assert.equal(validateCheckpointSequence(r1, r2).ok, true);
    // Replaying r1 twice fails idempotency check
    assert.equal(validateCheckpointSequence(r1, r1).ok, false);

    const env = makeReplayEnvelope({
      bubble_id: r1.bubble_id,
      arch: r1.arch,
      model_hash: r1.model_hash,
      terrain_patch_hash: 'sha256:terrain1',
      initial_state_hash: r1.initial_state_hash,
      final_state_hash: r1.final_state_hash,
    });
    assert.equal(env.arch, 'arm64');
    assert.equal(env.integrator, 'implicitfast');
    assert.equal(env.model_hash, 'sha256:model1');
    assert.equal(env.version, WORKER_PROTOCOL_VERSION);
  });
});
