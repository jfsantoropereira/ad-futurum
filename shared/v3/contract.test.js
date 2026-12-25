import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  validateAdf1Design,
  emptyV3StatsExtensions,
  normalizeWheelFriction,
  tireSolref,
  TIRE_SOLREF_LIMITS,
  DEFAULT_SUSPENSION_DAMPING_RATIO,
  DAMPER_LIMITS,
  DRILL_LIMITS,
  DIG_BREACH_DEFAULTS,
} from './contract.js';
import {
  CTRL_FRAME_BYTES,
  PHYSICS_DEFAULTS,
  WORKER_PROTOCOL_VERSION,
  REPLAY_ENVELOPE_VERSION,
  CONTROL_MODES,
  CONTROL_LOG_OPS,
  MACHINE_SNAPSHOT_KEYS,
  ACTUATE_LIMITS,
  CONTROL_PROGRAM_FORMAT,
  CONTROL_PROGRAM_LIMITS,
  CONTROL_PROGRAM_VARS,
  CONTROL_PROGRAM_FUNCS,
  clampActuatorEffort,
  actuatorHoldLossW,
  integrateActuatorEnergy_J,
  telescopingDelta_mJ,
  encodeControlFrame,
  decodeControlFrame,
  validateCheckpointReceipt,
  validateCheckpointSequence,
  makeReplayEnvelope,
  sanitizeActuateCommand,
  validateControlProgram,
} from './worker-protocol.js';
import {
  evaluateAdf1,
  registerV3Stage,
  unregisterV3Stage,
} from './pipeline.js';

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

  // Built as text, because JSON can hold a number too large to read (`1e999`).
  const withSegment = (fields) => JSON.parse(`{"format":"adf/1","name":"Path","kind":"structure","links":[{"id":"base","root":true,"solids":[{"material":"steel",
    "cad":{"op":"extrude","depth":0.2,"sketch":{"kind":"path","start":[0,0],"segments":[{"to":[0.4,0]},{${fields}"to":[0.4,0.4]},{"to":[0,0.4]}]}}}]}]}`);

  it('accepts every kind of path segment with finite numbers', () => {
    for (const fields of ['', '"type":"arc","bulge":0.3,', '"type":"arc","bulge":-0.3,', '"type":"arc","bulge":0,', '"type":"arc","via":[0.5,0.2],', '"cp1":[0.5,0.1],', '"cp1":[0.5,0.1],"cp2":[0.5,0.3],']) {
      const res = validateAdf1Structure(withSegment(fields));
      assert.equal(res.ok, true, `${fields} ${res.errors.join('; ')}`);
    }
  });

  it('path segment numbers must be finite', () => {
    const at = 'links[0].solids[0].cad.sketch.segments[1]';
    for (const bad of ['1e999', '-1e999', 'null', '"0.3"', '[0.3]']) {
      const { ok, errors } = validateAdf1Structure(withSegment(`"type":"arc","bulge":${bad},`));
      assert.equal(ok, false, bad);
      assert.equal(errors[0], `${at}.bulge: must be a finite number`);
    }
    for (const key of ['via', 'cp1', 'cp2']) {
      for (const bad of ['[1e999,0.2]', '[0.5,-1e999]', '[null,0.2]', '[0.5]', 'null', '0.5']) {
        const { ok, errors } = validateAdf1Structure(withSegment(`"${key}":${bad},`));
        assert.equal(ok, false, `${key} ${bad}`);
        assert.equal(errors[0], `${at}.${key}: must be [x, y] finite numbers`);
      }
    }
  });

  it('path segment numbers given by a parameter must be finite too', () => {
    const design = withSegment('"type":"arc","bulge":"$b",');
    design.params = { b: 0.3 };
    assert.equal(validateAdf1Structure(design).ok, true);
    design.params.b = Infinity;
    assert.equal(validateAdf1Structure(design).ok, false);
  });

  it('refuses a number that is not finite anywhere in a design', () => {
    const vehicle = JSON.parse(readFileSync(new URL('../../content/season0/scout.json', import.meta.url), 'utf8'));
    assert.equal(validateAdf1Structure(vehicle).ok, true);
    let tried = 0;
    const walk = (node, path) => {
      for (const [k, v] of Object.entries(node)) {
        const here = Array.isArray(node) ? `${path}[${k}]` : path ? `${path}.${k}` : k;
        if (v && typeof v === 'object') { walk(v, here); continue; }
        if (typeof v !== 'number') continue;
        for (const bad of [Infinity, -Infinity, NaN]) {
          node[k] = bad;
          assert.equal(validateAdf1Structure(vehicle).ok, false, `${here} = ${bad}`);
        }
        node[k] = v;
        tried++;
      }
    };
    walk(vehicle, '');
    assert.ok(tried > 100, `${tried} numbers`);
    assert.equal(validateAdf1Structure(vehicle).ok, true);
    // Fields without a check of their own.
    vehicle.links[0].solids.push({ material: 'steel', cad: { op: 'shell', thickness: 0.01, open_faces: [[0, Infinity, 0]], target: { op: 'box', size: [1, 1, 1] } } });
    assert.match(validateAdf1Structure(vehicle).errors[0], /open_faces\[0\]\[1\]: must be a finite number$/);
  });

  it('names only the first few of many numbers that are not finite', () => {
    const design = withSegment('');
    design.components = [{ type: 'radiator', link: 'base', size: Array(40_000).fill(Infinity) }];
    const { ok, errors } = validateAdf1Structure(design);
    assert.equal(ok, false);
    assert.equal(errors.filter((e) => e.endsWith('must be a finite number')).length, 10);
  });

  it('evaluates adf/1 through the staged pipeline', async () => {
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
    assert.equal(env.version, REPLAY_ENVELOPE_VERSION);
  });
});

// Rocker-bogie style suspension rover: two rockers coupled by a differential, sprung bogie,
// a closed-loop connect link and a weld, plus compliant wheel tyres.
function suspensionRoverAdf1() {
  const box = (size) => ({ op: 'box', size });
  const solid = (cad) => [{ material: 'aluminum', cad }];
  const wheel = (id) => ({ id, solids: solid({ op: 'cylinder', radius: '$wheel_r', height: 0.2, rot: [90, 0, 0] }) });
  return {
    format: ADF1_FORMAT,
    name: 'Rocker Bogie',
    kind: 'vehicle',
    params: { wheel_r: 0.3, k_rocker: 1500, ref_deg: 5, tire_k: 9000, mu: 0.9, ratio: -1 },
    links: [
      { id: 'chassis', root: true, pos: [0, 0.8, 0], solids: solid(box([1.6, 0.3, 1.0])) },
      { id: 'rocker_l', solids: solid(box([1.2, 0.08, 0.08])) },
      { id: 'rocker_r', solids: solid(box([1.2, 0.08, 0.08])) },
      { id: 'bogie_l', solids: solid(box([0.8, 0.08, 0.08])) },
      { id: 'strut_l', solids: solid(box([0.3, 0.05, 0.05])) },
      wheel('wheel_l'),
      wheel('wheel_r'),
    ],
    joints: [
      { id: 'j_rocker_l', type: 'revolute', parent: 'chassis', child: 'rocker_l', parent_pos: [0, -0.2, -0.6], axis: [0, 0, 1], limits: [-30, 30],
        joint_stiffness: '$k_rocker', springref: '$ref_deg', joint_damping: 40, armature: 0.05 },
      { id: 'j_rocker_r', type: 'revolute', parent: 'chassis', child: 'rocker_r', parent_pos: [0, -0.2, 0.6], axis: [0, 0, 1], limits: [-30, 30],
        joint_stiffness: 1500, springref: -5, joint_damping: 40, armature: 0.05 },
      { id: 'j_bogie_l', type: 'revolute', parent: 'rocker_l', child: 'bogie_l', parent_pos: [-0.5, -0.1, 0], axis: [0, 0, 1], limits: [-25, 25] },
      { id: 'j_strut_l', type: 'fixed', parent: 'bogie_l', child: 'strut_l', parent_pos: [0.2, 0, 0] },
      { id: 'j_wheel_l', type: 'continuous', parent: 'bogie_l', child: 'wheel_l', parent_pos: [-0.35, -0.15, 0], axis: [0, 0, 1],
        actuator: { mode: 'velocity', power_w: 400, damping: 30 } },
      { id: 'j_wheel_r', type: 'continuous', parent: 'rocker_r', child: 'wheel_r', parent_pos: [0.5, -0.2, 0], axis: [0, 0, 1],
        actuator: { mode: 'velocity', power_w: 400, damping: 30 } },
    ],
    equality: [
      { type: 'joint', joint1: 'j_rocker_l', joint2: 'j_rocker_r', polycoef: [0, '$ratio', 0, 0, 0] },
      { type: 'connect', body1: 'chassis', body2: 'strut_l', anchor: [-0.3, -0.2, -0.6], solref: [0.01, 1], solimp: [0.9, 0.95, 0.001] },
      { type: 'weld', body1: 'rocker_r', body2: 'wheel_r', relpose: [0.5, -0.2, 0, 1, 0, 0, 0], solimp: [0.9, 0.95, 0.001, 0.5, 2] },
    ],
    components: [
      { type: 'wheel_drive', link: 'wheel_l', joint: 'j_wheel_l', radius: '$wheel_r', width: 0.2, friction: '$mu', tire_stiffness: '$tire_k', tire_damping: 150 },
      { type: 'wheel_drive', link: 'wheel_r', joint: 'j_wheel_r', radius: 0.3, width: 0.2, friction: [1.1, 0.03, 0.01] },
    ],
  };
}

function expectErr(mutate, re) {
  const d = suspensionRoverAdf1();
  mutate(d);
  const res = validateAdf1Structure(d);
  assert.equal(res.ok, false, `expected failure matching ${re}`);
  assert.match(res.errors.join('\n'), re);
}

describe('Stage 2 adf/1 suspension, linkage & tyre schema (V35 2.1)', () => {
  it('accepts a full suspension design and resolves $params in joints, equality and components', () => {
    const res = validateAdf1Design(suspensionRoverAdf1());
    assert.equal(res.ok, true, res.errors.join('; '));
    const r = res.resolved;
    assert.equal(r.joints[0].joint_stiffness, 1500);
    assert.equal(r.joints[0].springref, 5);
    assert.deepEqual(r.equality[0].polycoef, [0, -1, 0, 0, 0]);
    assert.equal(r.components[0].friction, 0.9);
    assert.equal(r.components[0].tire_stiffness, 9000);
    assert.deepEqual(res.warnings, []);
    assert.equal(r.components[0].radius, 0.3);

    const bad = suspensionRoverAdf1();
    bad.equality[0].polycoef[1] = '$nope';
    const br = resolveAdf1Params(bad);
    assert.equal(br.ok, false);
    assert.match(br.errors.join('\n'), /equality\[0\]\.polycoef\[1\]: unknown parameter/);
    const bad2 = suspensionRoverAdf1();
    bad2.joints[1].armature = '$missing';
    assert.match(resolveAdf1Params(bad2).errors.join('\n'), /joints\[1\]\.armature: unknown parameter/);
    const bad3 = suspensionRoverAdf1();
    bad3.components[1].tire_damping = '$missing';
    assert.match(resolveAdf1Params(bad3).errors.join('\n'), /components\[1\]\.tire_damping: unknown parameter/);
  });

  it('jointToSI converts springref deg -> rad for rotary, keeps metres for prismatic', () => {
    const r = validateAdf1Structure(suspensionRoverAdf1()).resolved;
    const s = jointToSI(r.joints[0]);
    assert.equal(s.joint_stiffness, 1500);
    assert.ok(Math.abs(s.springref_si - 5 * DEG_TO_RAD) < 1e-12);
    assert.equal(s.armature, 0.05);
    assert.equal(s.joint_damping, 40);
    const pz = jointToSI({ id: 'p', type: 'prismatic', parent: 'a', child: 'b', axis: [0, 1, 0], limits: [-0.1, 0.1], springref: 0.04, joint_stiffness: 9000 });
    assert.equal(pz.springref_si, 0.04);
    assert.equal(pz.joint_stiffness, 9000);
    const bare = jointToSI({ id: 'c', type: 'continuous', parent: 'a', child: 'b', axis: [0, 0, 1] });
    assert.equal(bare.joint_stiffness, 0);
    assert.equal(bare.springref_si, 0);
    assert.equal(bare.armature, 0);
  });

  it('validates joint passive suspension fields', () => {
    expectErr((d) => { d.joints[0].joint_stiffness = -1; }, /joints\[0\]\.joint_stiffness: must be a finite number >= 0/);
    expectErr((d) => { d.joints[0].joint_stiffness = Infinity; }, /joints\[0\]\.joint_stiffness/);
    expectErr((d) => { d.joints[0].joint_stiffness = '12'; }, /joints\[0\]\.joint_stiffness/);
    expectErr((d) => { d.joints[3].joint_stiffness = 100; }, /joints\[3\]\.joint_stiffness: forbidden on fixed joint/);
    expectErr((d) => { d.joints[0].springref = NaN; }, /joints\[0\]\.springref: must be a finite number/);
    expectErr((d) => { d.joints[0].springref = [1]; }, /joints\[0\]\.springref/);
    expectErr((d) => { d.joints[0].armature = -0.1; }, /joints\[0\]\.armature: must be a finite number >= 0/);
    expectErr((d) => { d.joints[0].joint_damping = -2; }, /joints\[0\]\.joint_damping: must be >= 0/);
    expectErr((d) => { d.joints[0].joint_damping = NaN; }, /joints\[0\]\.joint_damping: must be >= 0/);
    // zero is a legal spring rate, damping and armature; negative springref is legal
    const ok = suspensionRoverAdf1();
    Object.assign(ok.joints[2], { joint_stiffness: 0, joint_damping: 0, armature: 0, springref: -12 });
    assert.equal(validateAdf1Structure(ok).ok, true);
  });

  it('validates equality entries (connect, joint, weld)', () => {
    expectErr((d) => { d.equality = {}; }, /equality: must be an array/);
    expectErr((d) => { d.equality = Array.from({ length: 33 }, () => ({ type: 'weld', body1: 'chassis', body2: 'rocker_l' })); }, /equality: 33 entries exceed max 32/);
    expectErr((d) => { d.equality[0] = null; }, /equality\[0\]: object required/);
    expectErr((d) => { d.equality[0].type = 'tendon'; }, /equality\[0\]\.type: unknown equality type "tendon"/);
    expectErr((d) => { d.equality[0].anchor = [0, 0, 0]; }, /equality\[0\]\.anchor: unknown or disallowed field/);
    expectErr((d) => { d.equality[1].polycoef = [0, 1, 0, 0, 0]; }, /equality\[1\]\.polycoef: unknown or disallowed field/);
    // joint coupling
    expectErr((d) => { d.equality[0].joint2 = 'j_ghost'; }, /equality\[0\]\.joint2: unknown joint "j_ghost"/);
    expectErr((d) => { d.equality[0].joint1 = 'j_strut_l'; }, /equality\[0\]\.joint1: joint "j_strut_l" is fixed/);
    expectErr((d) => { d.equality[0].joint2 = 'j_rocker_l'; }, /equality\[0\]: joint1 and joint2 must differ/);
    expectErr((d) => { d.equality[0].polycoef = [0, -1, 0, 0]; }, /equality\[0\]\.polycoef: must be \[c0, c1, c2, c3, c4\]/);
    expectErr((d) => { d.equality[0].polycoef = [0, -1, 0, 0, NaN]; }, /equality\[0\]\.polycoef/);
    expectErr((d) => { delete d.equality[0].polycoef; }, /equality\[0\]\.polycoef/);
    // connect
    expectErr((d) => { d.equality[1].body2 = 'nowhere'; }, /equality\[1\]\.body2: unknown link "nowhere"/);
    expectErr((d) => { delete d.equality[1].body1; }, /equality\[1\]\.body1: unknown link/);
    expectErr((d) => { d.equality[1].body2 = 'chassis'; }, /equality\[1\]: body1 and body2 must differ/);
    expectErr((d) => { delete d.equality[1].anchor; }, /equality\[1\]\.anchor: required/);
    expectErr((d) => { d.equality[1].anchor = [0, 1]; }, /equality\[1\]\.anchor/);
    expectErr((d) => { d.equality[1].solref = [0.01]; }, /equality\[1\]\.solref: must be \[a, b\]/);
    expectErr((d) => { d.equality[1].solimp = [0.9, 0.95]; }, /equality\[1\]\.solimp: must be 3\.\.5/);
    expectErr((d) => { d.equality[1].solimp = [0.9, 0.95, 0.001, 0.5, 2, 1]; }, /equality\[1\]\.solimp/);
    // weld
    expectErr((d) => { d.equality[2].relpose = [0, 0, 0, 0, 0, 0, 0]; }, /equality\[2\]\.relpose: quaternion must have non-zero norm/);
    expectErr((d) => { d.equality[2].relpose = [0, 0, 0, 1, 0, 0]; }, /equality\[2\]\.relpose: must be \[px, py, pz, qw, qx, qy, qz\]/);
    expectErr((d) => { d.equality[2].body1 = 'wheel_r'; }, /equality\[2\]: body1 and body2 must differ/);
    expectErr((d) => { d.equality[2].anchor = [0, 0, 0]; }, /equality\[2\]\.anchor: unknown or disallowed field/);
    // weld without relpose and connect without solref/solimp are valid
    const ok = suspensionRoverAdf1();
    delete ok.equality[2].relpose;
    delete ok.equality[1].solref;
    delete ok.equality[1].solimp;
    assert.equal(validateAdf1Structure(ok).ok, true);
    const none = suspensionRoverAdf1();
    none.equality = [];
    assert.equal(validateAdf1Structure(none).ok, true);
  });

  it('validates wheel_drive friction and tyre compliance', () => {
    expectErr((d) => { d.components[0].friction = 0; }, /components\[0\]\.friction: must be > 0/);
    expectErr((d) => { d.components[0].friction = -0.5; }, /components\[0\]\.friction: must be > 0/);
    expectErr((d) => { d.components[0].friction = [0, 0.02, 0.01]; }, /components\[0\]\.friction: must be \[sliding > 0/);
    expectErr((d) => { d.components[0].friction = [0.8, -0.02, 0.01]; }, /components\[0\]\.friction/);
    expectErr((d) => { d.components[0].friction = [0.8, 0.02]; }, /components\[0\]\.friction/);
    expectErr((d) => { d.components[0].friction = 'grippy'; }, /components\[0\]\.friction: must be a number or/);
    expectErr((d) => { d.components[0].tire_stiffness = 0; }, /components\[0\]\.tire_stiffness: must be a finite number > 0/);
    expectErr((d) => { d.components[0].tire_stiffness = Infinity; }, /components\[0\]\.tire_stiffness/);
    expectErr((d) => { d.components[0].tire_damping = -1; }, /components\[0\]\.tire_damping: must be a finite number > 0/);
    expectErr((d) => { d.components.push({ type: 'battery', link: 'chassis', size: [0.2, 0.2, 0.2], chem: 'nmc', friction: 0.8 }); },
      /components\[2\]\.friction: only allowed on wheel_drive components/);
    expectErr((d) => { d.components.push({ type: 'lidar', link: 'chassis', tire_stiffness: 10 }); },
      /components\[2\]\.tire_stiffness: only allowed on wheel_drive/);
    expectErr((d) => { d.components[0].tire_grip = 2; }, /components\[0\]\.tire_grip: unknown or disallowed field/);
  });

  it('normalizes wheel friction and maps tyre compliance to MuJoCo direct solref', () => {
    assert.deepEqual(normalizeWheelFriction(undefined), [0.85, 0.02, 0.015]);
    assert.deepEqual(normalizeWheelFriction(1.2), [1.2, 0.02, 0.015]);
    assert.deepEqual(normalizeWheelFriction([1.1, 0.03, 0.01]), [1.1, 0.03, 0.01]);
    assert.equal(tireSolref(undefined, undefined), null);
    assert.deepEqual(tireSolref(10000, 150), [-10000, -150]);
    assert.deepEqual(tireSolref(10000, undefined), [-10000, -200]);
    assert.deepEqual(tireSolref(undefined, 200), [-10000, -200]);
    // Stability caps (MuJoCo refsafe floor at dt = 4 ms); metadata callers can opt out.
    assert.deepEqual({ ...TIRE_SOLREF_LIMITS }, { max_stiffness: 17000, max_damping: 260 });
    assert.deepEqual(tireSolref(200000, 2000), [-17000, -260]);
    assert.deepEqual(tireSolref(200000, undefined), [-17000, -260]);
    assert.deepEqual(tireSolref(200000, 2000, { clamp: false }), [-200000, -2000]);
    const d = suspensionRoverAdf1();
    d.components[0].tire_stiffness = 200000;
    const res = validateAdf1Structure(d);
    assert.equal(res.ok, true);
    assert.match(res.warnings.join('\n'), /components\[0\]: tyre solref \[-200000, -150\] capped to \[-17000, -150\]/);
  });
});

describe('Wave 2 frozen contracts (dampers, drills, actuate, adf-ctrl/1)', () => {
  function damperDrillRover() {
    const d = sampleRoverAdf1();
    d.links.push(
      { id: 'bogie_l', solids: [{ id: 'bogie_bar', material: 'steel', cad: { op: 'box', size: [0.6, 0.08, 0.08] } }] },
      { id: 'auger', solids: [{ id: 'auger_bit', material: 'steel', cad: { op: 'cylinder', radius: 0.12, height: 0.8 } }] },
    );
    d.joints.push(
      {
        id: 'j_bogie_l', type: 'revolute', parent: 'chassis', child: 'bogie_l',
        parent_pos: [0, -0.2, 0.5], axis: [0, 0, 1], limits: [-25, 25], stowed_q: 0,
        joint_stiffness: 1800,
      },
      {
        id: 'j_drill_spin', type: 'continuous', parent: 'arm_boom', child: 'auger',
        parent_pos: [0.6, -0.1, 0], axis: [0, 1, 0], stowed_q: 0,
        actuator: { mode: 'velocity', power_w: 1200, damping: 40, max_effort: 400 },
      },
    );
    d.components.push(
      {
        type: 'damper', id: 'bogie_damper_l', link: 'bogie_l', joint: 'j_bogie_l',
        damping: 80, min_damping: 10, max_damping: 400, stiffness: 200,
      },
      {
        type: 'damper', id: 'strut_front_l', link: 'chassis', pos: [0.2, 0.1, 0.4],
        link2: 'bogie_l', pos2: [0.1, 0, 0], damping: 120, stiffness: 600, rest_length: 0.55, range: [0.25, 0.9],
      },
      {
        type: 'drill', id: 'core_drill', link: 'auger', joint: 'j_drill_spin',
        pos: [0, -0.4, 0], radius: 0.12, length: 0.8, axis: [0, -1, 0],
      },
    );
    return d;
  }

  it('validates Mode A joint dampers, Mode B spatial tendon dampers, and rejects bypasses', () => {
    // The limits the physics worker shares.
    assert.deepEqual([DEFAULT_SUSPENSION_DAMPING_RATIO, DAMPER_LIMITS.max_damping, DRILL_LIMITS.min_radius_m, DIG_BREACH_DEFAULTS.min_breach_m], [0.65, 5000, 0.04, 0.03]);

    const ok = validateAdf1Structure(damperDrillRover());
    assert.equal(ok.ok, true, `unexpected errors: ${ok.errors.join('; ')}`);

    // Reject damper on actuated joint (prevents zero-energy brake bypass)
    const actuatedDamper = damperDrillRover();
    actuatedDamper.components.push({
      type: 'damper', id: 'cheat_brake', link: 'wheel_fl', joint: 'j_wheel_fl', damping: 500,
    });
    const actRes = validateAdf1Structure(actuatedDamper);
    assert.equal(actRes.ok, false);
    assert.match(actRes.errors.join('\n'), /zero-energy brake bypass/);

    // Reject duplicate damper id, missing id, both joint & link2, link2 === link, out-of-bounds damping
    const bad = damperDrillRover();
    bad.components.push(
      { type: 'damper', id: 'bogie_damper_l', link: 'bogie_l', joint: 'j_bogie_l', damping: 50 },
      { type: 'damper', link: 'bogie_l', joint: 'j_bogie_l', damping: 50 },
      { type: 'damper', id: 'both_modes', link: 'chassis', joint: 'j_bogie_l', link2: 'bogie_l', damping: 50 },
      { type: 'damper', id: 'self_link', link: 'chassis', link2: 'chassis', damping: 50 },
      { type: 'damper', id: 'bad_bounds', link: 'bogie_l', joint: 'j_bogie_l', damping: 5, min_damping: 20, max_damping: 10 },
    );
    const badRes = validateAdf1Structure(bad);
    assert.equal(badRes.ok, false);
    const msg = badRes.errors.join('\n');
    assert.match(msg, /duplicate damper id/);
    assert.match(msg, /required valid slug for damper/);
    assert.match(msg, /either joint .* or link2/);
    assert.match(msg, /must differ from link/);
    assert.match(msg, /min_damping: must be <= max_damping/);
    assert.match(msg, /damping: must be >= min_damping/);

    // Reject damper-only keys on non-damper components
    const leak = damperDrillRover();
    leak.components[0].damping = 10;
    assert.match(validateAdf1Structure(leak).errors.join('\n'), /only allowed on damper components/);
  });

  it('validates drill components and enforces authored actuated joint H2 accounting', () => {
    // Missing joint rejected
    const noJoint = damperDrillRover();
    delete noJoint.components[noJoint.components.length - 1].joint;
    assert.match(validateAdf1Structure(noJoint).errors.join('\n'), /drill requires an authored actuated joint/);

    // Passive joint rejected
    const passiveJoint = damperDrillRover();
    passiveJoint.components[passiveJoint.components.length - 1].joint = 'j_bogie_l';
    assert.match(validateAdf1Structure(passiveJoint).errors.join('\n'), /must have an actuator/);

    // Separate power_w on drill rejected (must use joint.actuator.power_w)
    const dupPower = damperDrillRover();
    dupPower.components[dupPower.components.length - 1].power_w = 500;
    assert.match(validateAdf1Structure(dupPower).errors.join('\n'), /not drill\.power_w/);

    // Bad radius/length/axis rejected
    const badGeom = damperDrillRover();
    Object.assign(badGeom.components[badGeom.components.length - 1], { radius: 0.01, length: 9, axis: [0, 0, 0] });
    const bgMsg = validateAdf1Structure(badGeom).errors.join('\n');
    assert.match(bgMsg, /\.radius:/);
    assert.match(bgMsg, /\.length:/);
    assert.match(bgMsg, /\.axis:/);
  });

  it('freezes Wave 2 protocol constants, replay v2, and sanitizeActuateCommand', () => {
    assert.ok(CONTROL_MODES.includes('program'));
    assert.ok(CONTROL_LOG_OPS.includes('set_damping'));
    assert.ok(CONTROL_LOG_OPS.includes('actuate'));
    assert.ok(CONTROL_LOG_OPS.includes('program_set'));
    assert.ok(CONTROL_LOG_OPS.includes('program_stop'));
    assert.deepEqual([...MACHINE_SNAPSHOT_KEYS], ['dampers', 'excavation', 'actuate', 'program']);

    const env = makeReplayEnvelope({
      bubble_id: 'b1', arch: 'x86_64', model_hash: 'm', terrain_hash: 't',
      initial_state_hash: 's0', final_state_hash: 's1',
    });
    assert.equal(env.version, 2);

    const ok = sanitizeActuateCommand({
      throttle: 2.5,
      steer: -3,
      scoop_curl: 0.6,
      dig: true,
      drill: 1,
      drill_speed: 1.4,
      joint_targets: { j_arm_pitch: -0.4 },
      dampers: { bogie_damper_l: 120 },
      duration_s: 3.5,
    });
    assert.equal(ok.ok, true, ok.errors.join('; '));
    assert.equal(ok.cmd.throttle, 1);
    assert.equal(ok.cmd.steer, -1);
    assert.equal(ok.cmd.scoop_pitch, 0.6);
    assert.equal(ok.cmd.scoop_curl, undefined);
    assert.equal(ok.cmd.dig, true);
    assert.equal(ok.cmd.drill, true);
    assert.equal(ok.cmd.drill_speed, 1);
    assert.equal(ok.cmd.duration_s, 3.5);

    const bad = sanitizeActuateCommand({
      unknown_key: 1,
      throttle: NaN,
      dampers: { bogie_damper_l: -5 },
      duration_s: ACTUATE_LIMITS.max_duration_s + 1,
    });
    assert.equal(bad.ok, false);
    const bmsg = bad.errors.join('\n');
    assert.match(bmsg, /unknown field/);
    assert.match(bmsg, /throttle: finite number/);
    assert.match(bmsg, /dampers\.bogie_damper_l/);
    assert.match(bmsg, /duration_s:/);
  });

  it('validates adf-ctrl/1 programs and rejects non-deterministic/unsafe expressions', () => {
    assert.equal(CONTROL_PROGRAM_FORMAT, 'adf-ctrl/1');
    assert.ok(CONTROL_PROGRAM_VARS.includes('scoop_clearance_m'));
    assert.ok(CONTROL_PROGRAM_FUNCS.includes('wrap_deg'));
    assert.ok(!CONTROL_PROGRAM_FUNCS.includes('sin'));

    const validProg = {
      format: 'adf-ctrl/1',
      initial: 'approach',
      max_runtime_s: 120,
      vars: { kp: 0.025, digs_done: 0 },
      states: {
        approach: {
          outputs: {
            throttle: 'clamp(target_dist_m * 0.2, 0.1, 0.8)',
            steer: 'clamp(wrap_deg(target_bearing_deg) * kp, -1, 1)',
            dampers: { bogie_damper_l: 'tilt_deg > 12 ? 250 : 80' },
          },
          transitions: [
            { when: 'target_dist_m < 1.5 && speed_mps < 0.4', to: 'plunge' },
          ],
        },
        plunge: {
          outputs: { throttle: 0, arm_pitch: -0.7, scoop_pitch: -0.5, dig: true },
          set_vars: { digs_done: 'digs_done + (scoop_breached ? 1 : 0)' },
          transitions: [
            { when: 'payload_soil_kg >= 50 || state_t_s > 8', to: 'done' },
          ],
        },
        done: {
          terminal: true,
          outputs: { brake: true },
        },
      },
    };
    const res = validateControlProgram(validProg);
    assert.equal(res.ok, true, `unexpected errors: ${res.errors.join('; ')}`);

    // Reject exponentiation '**', libm sin(), unknown var, unknown target state
    const badExpr = structuredClone(validProg);
    badExpr.states.approach.outputs.throttle = 'target_dist_m ** 2';
    badExpr.states.approach.outputs.steer = 'sin(heading_deg)';
    badExpr.states.plunge.set_vars.digs_done = 'mystery_var + 1';
    badExpr.states.approach.transitions[0].to = 'nonexistent';
    const bRes = validateControlProgram(badExpr);
    assert.equal(bRes.ok, false);
    const msg = bRes.errors.join('\n');
    assert.match(msg, /exponentiation "\*\*" is forbidden/);
    assert.match(msg, /disallowed function "sin"/);
    assert.match(msg, /unknown identifier "mystery_var"/);
    assert.match(msg, /unknown target state "nonexistent"/);

    // Reject excessive nesting depth
    const deep = structuredClone(validProg);
    deep.states.approach.outputs.throttle = '('.repeat(CONTROL_PROGRAM_LIMITS.max_parse_depth + 2) + '1' + ')'.repeat(CONTROL_PROGRAM_LIMITS.max_parse_depth + 2);
    assert.match(validateControlProgram(deep).errors.join('\n'), /depth_limit/);
  });

  it('drill validation matches physics-worker: rejects prismatic joint, sibling joint, and misaligned axis', () => {
    const base = {
      format: 'adf/1',
      name: 'Drill Parity Rover',
      links: [
        { id: 'chassis', root: true, solids: [{ id: 'body', material: 'aluminum', cad: { op: 'box', size: [1.0, 0.3, 0.8] } }] },
        { id: 'wheel_l', solids: [{ id: 'w', material: 'rubber', cad: { op: 'cylinder', radius: 0.2, height: 0.1 } }] },
        { id: 'mast', solids: [{ id: 'm', material: 'aluminum', cad: { op: 'box', size: [0.1, 0.4, 0.1] } }] },
        { id: 'bit', solids: [{ id: 'b', material: 'steel', cad: { op: 'cylinder', radius: 0.08, height: 0.5 } }] },
      ],
      joints: [
        { id: 'j_wheel', type: 'continuous', parent: 'chassis', child: 'wheel_l', axis: [0, 0, 1], actuator: { mode: 'velocity', max_effort: 40, power_w: 200 } },
        { id: 'j_feed', type: 'prismatic', parent: 'chassis', child: 'mast', axis: [0, 1, 0], limits: [-0.8, 0.1], actuator: { mode: 'position', max_effort: 500, power_w: 600 } },
        { id: 'j_spin', type: 'continuous', parent: 'mast', child: 'bit', axis: [0, 1, 0], actuator: { mode: 'velocity', max_effort: 100, power_w: 1000 } },
      ],
      components: [
        { id: 'core_drill', type: 'drill', link: 'bit', joint: 'j_spin', axis: [0, -1, 0], radius: 0.12, length: 0.6 },
      ],
    };
    assert.equal(validateAdf1Structure(base).ok, true);

    // 1. Prismatic joint rejected
    const prism = structuredClone(base);
    prism.components[0].joint = 'j_feed';
    const rPrism = validateAdf1Structure(prism);
    assert.equal(rPrism.ok, false);
    assert.match(rPrism.errors.join('\n'), /must be a rotary/);

    // 2. Sibling rotary joint (wheel) does not drive bit link
    const sibling = structuredClone(base);
    sibling.components[0].joint = 'j_wheel';
    const rSib = validateAdf1Structure(sibling);
    assert.equal(rSib.ok, false);
    assert.match(rSib.errors.join('\n'), /does not drive drill link/);

    // 3. Perpendicular spin axis rejected
    const badAxis = structuredClone(base);
    badAxis.joints[2].axis = [1, 0, 0];
    const rAxis = validateAdf1Structure(badAxis);
    assert.equal(rAxis.ok, false);
    assert.match(rAxis.errors.join('\n'), /must align with spin joint/);

    // 4. Malformed child_rot / parent_rot returns validation errors instead of throwing TypeError
    const badRot = structuredClone(base);
    badRot.joints[2].child_rot = 5;
    badRot.joints[1].parent_rot = 'oops';
    const rRot = validateAdf1Structure(badRot);
    assert.equal(rRot.ok, false);
    assert.match(rRot.errors.join('\n'), /child_rot/);
    assert.match(rRot.errors.join('\n'), /parent_rot/);
  });
});
