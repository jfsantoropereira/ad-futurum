// Full V3 Cross-Pillar Integration Test (Orch 1 + Orch 2 + Orch 3 + Orch 4 + mount.js)
// Exercises:
//  1. All 4 pipeline stages registered by importing server/v3/mount.js (`cad`, `structural`, `thermal`, `propulsion`)
//  2. Full 4-stage `adf/1` evaluation of the 6-link rover + methalox inter-site flyer
//  3. Multi-format export (`step`, `usda`, `usdz`, `mjcf`, `urdf`, `glb`) + optional live MuJoCo 4.1 compile/step check
//  4. Live world + books + mountV3Api + wireV3CrossLinks:
//     - Orch 2 checkpoint -> world.v3.settleMachineDraw({ kind: 'actuate' }) + automatic waste_heat_mJ -> Orch 3 ingestWasteHeat (never metered!)
//     - Orch 3 Korolev diurnal night survival heating -> world.v3.settleMachineDraw({ kind: 'heat' })
//     - Orch 4 Jezero -> Korolev methalox launch -> automatic Orch 2 bubble hibernate on detach & `flyer_landed` emit on arrival
//     - `books.check()` reports 0 violations (`clean`) on both `jezero` and `korolev`

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import express from 'express';

import { ADF1_FORMAT } from '../../shared/v3/contract.js';
import { registeredV3Stages } from '../../shared/v3/pipeline.js';
import { evaluateAdf1WithCad } from '../../shared/cad/evaluate.js';
import { makeSixLinkRoverAdf1 } from '../../shared/cad/rover-fixture.js';
import { exportAdf1Format, SUPPORTED_EXPORT_FORMATS } from '../../shared/export/index.js';
import { sunAtSite } from '../../shared/marstime.js';
import { SITES } from '../../shared/constants.js';

import { makeBooks } from '../econ/books.js';
import { makeMarketRuntime } from '../econ/market.js';
import { openStore } from '../storage.js';
import { makeWorld } from '../world.js';
import { mountV3Api, v3McpWriteNames, wireV3CrossLinks } from '../v3/mount.js';
import { close as closeOrch1 } from '../v3/orch1-export.js';
import { getPhysicsBridge, close as closeOrch2 } from '../v3/orch2-physics.js';
import { getWorldThermal, close as closeOrch3 } from '../v3/orch3-thermal.js';
import { getFlightManager, close as closeOrch4 } from '../v3/orch4-flights.js';
import { EPOCH, flat, harness, make } from './world-fixture.js';

function findSiteNightMs(siteKey, startMs = EPOCH) {
  const site = SITES[siteKey];
  for (let h = 0; h < 30; h++) {
    const t = startMs + h * 3600_000;
    const sun = sunAtSite(site.lat, site.lon, t);
    if (sun.ltst >= 0.5 && sun.ltst <= 2.5) return t;
  }
  return startMs;
}

function makeInterSiteFlyerAdf1() {
  const components = [
    { id: 'eng_main', type: 'thruster', link: 'body', pos: [0, -1.6, 0], thrust_n: 120_000, isp_s: 360, radius: 0.45, height: 0.9 },
    { id: 'tank_lox', type: 'tank', link: 'body', pos: [0, 0.3, 0], fluid: 'oxygen', material: 'aluminum', radius: 1.05, height: 3.6, emissivity: 0.05 },
    { id: 'tank_ch4', type: 'tank', link: 'body', pos: [0, -0.7, 0], fluid: 'methane', material: 'aluminum', radius: 0.96, height: 3.1, emissivity: 0.05 },
    { id: 'cargo_1', type: 'cargo_bay', link: 'body', pos: [0, 1.6, 0], size: [1.8, 1.4, 1.8], capacity_kg: 1500, material: 'aluminum' },
  ];
  for (let i = 0; i < 4; i++) {
    components.push({
      id: `leg_${i}`,
      type: 'landing_leg',
      link: 'body',
      material: 'titanium',
      radius: 0.08,
      height: 2.2,
    });
  }
  return {
    format: ADF1_FORMAT,
    name: 'V3 Inter-Site Methalox Hopper',
    kind: 'flyer',
    links: [
      {
        id: 'body',
        root: true,
        pos: [0, 2.0, 0],
        solids: [
          { id: 'frame', material: 'aluminum', cad: { op: 'box', size: [1.4, 0.25, 1.4] } },
          { id: 'mli', material: 'insulation', cad: { op: 'box', size: [0.4, 0.4, 0.04] } },
        ],
      },
    ],
    joints: [],
    components,
  };
}

function makeMockWorkerAdapter(workerId, arch) {
  let ckptCb = null;
  let poseCb = null;
  const rpcs = [];
  const bubbles = new Map();
  return {
    rpcs,
    emitCheckpoint(ckpt) { ckptCb?.(ckpt); },
    emitPose(frame) { poseCb?.(frame); },
    adapter: {
      onPose(cb) { poseCb = cb; },
      onCheckpoint(cb) { ckptCb = cb; },
      rpc(msg) {
        rpcs.push(msg);
        if (msg.type === 'bubble_open') {
          bubbles.set(msg.bubble_id, { ...msg, arch });
          return {
            type: 'bubble_opened',
            bubble_id: msg.bubble_id,
            worker_id: workerId,
            arch,
            model_hash: `sha256:model-${arch}`,
            terrain_patch_hash: 'sha256:terrain-1',
            initial_state_hash: 'sha256:state-0',
            machines: msg.machines.map((m) => m.id),
          };
        }
        if (msg.type === 'bubble_hibernate') {
          bubbles.delete(msg.bubble_id);
          return {
            type: 'bubble_hibernate',
            bubble_id: msg.bubble_id,
            arch,
            ok: true,
            snapshot: { tick: 100, arch },
          };
        }
        return { ok: true, type: `${msg.type}_ack` };
      },
      attachControl() {
        return { send() {}, close() {} };
      },
      close() {},
    },
  };
}

test('V3 pipeline registers all 4 stages and evaluates rover + flyer + exports all 6 formats', async (t) => {
  t.after(async () => {
    await closeOrch1();
  });

  // 1. All 4 V3 stages must be registered in canonical order by importing server/v3/mount.js
  assert.deepEqual(registeredV3Stages(), ['cad', 'structural', 'thermal', 'propulsion']);
  const writes = new Set(v3McpWriteNames());
  assert.ok(writes.has('machine_control_mode'));
  assert.ok(writes.has('flight_launch'));
  assert.ok(writes.has('flyer_refuel'));

  // 2. Evaluate 6-link articulated Mars rover through all 4 stages
  const roverEval = await evaluateAdf1WithCad(makeSixLinkRoverAdf1(), {
    includeStep: true,
    includeMeshes: true,
    timeoutMs: 120000,   // the kernel's cold start counts against the 5 s default
  });
  assert.equal(roverEval.ok, true, `rover errors: ${JSON.stringify(roverEval.errors)}`);
  assert.equal(roverEval.stats.v3.links_physics.length, 6);
  assert.ok(roverEval.stats.mass_kg > 50, `expected rover mass > 50 kg, got ${roverEval.stats.mass_kg}`);
  assert.ok(roverEval.stats.v3.structural, 'expected Orch 3 structural slot');
  assert.ok(roverEval.stats.v3.thermal, 'expected Orch 3 thermal slot');
  assert.equal(roverEval.stats.v3.propulsion, null, 'rover has no rocket propulsion');

  // 3. Export rover to all 6 supported formats (step, usda, usdz, mjcf, urdf, glb)
  const exportsByFmt = {};
  for (const fmt of SUPPORTED_EXPORT_FORMATS) {
    const out = exportAdf1Format(fmt, roverEval.resolved, roverEval.stats, {
      stepBytes: roverEval.stepBytes,
      linkMeshes: roverEval.link_meshes,
    });
    assert.ok(out.bytes.byteLength > 64, `${fmt} export unexpectedly small (${out.bytes.byteLength} B)`);
    exportsByFmt[fmt] = out;
  }
  assert.ok(new TextDecoder().decode(exportsByFmt.step.bytes).includes('ISO-10303-21'));
  assert.ok(exportsByFmt.usda.text.includes('#usda 1.0'));
  assert.equal(exportsByFmt.usdz.bytes[0], 0x50); // 'P'
  assert.equal(exportsByFmt.usdz.bytes[1], 0x4b); // 'K'
  assert.ok(exportsByFmt.mjcf.text.includes('<mujoco'));
  assert.ok(exportsByFmt.urdf.text.includes('<robot'));
  assert.equal(new TextDecoder().decode(exportsByFmt.glb.bytes.slice(0, 4)), 'glTF');

  // 4. Optional live MuJoCo 4.1 compile & step verification of Orch 1's exported MJCF
  if (process.env.ADF_TEST_PYTHON) {
    const pyScript = `
import sys, json, mujoco, numpy as np
xml = sys.stdin.read()
m = mujoco.MjModel.from_xml_string(xml)
d = mujoco.MjData(m)
for _ in range(25):
    mujoco.mj_step(m, d)
assert np.all(np.isfinite(d.qpos)), "non-finite qpos"
assert np.all(np.isfinite(d.qvel)), "non-finite qvel"
print(json.dumps({"nbody": int(m.nbody), "njnt": int(m.njnt), "nu": int(m.nu), "mass": float(np.sum(m.body_mass))}))
`;
    const stdout = execFileSync(process.env.ADF_TEST_PYTHON, ['-c', pyScript], {
      input: exportsByFmt.mjcf.text,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout.trim());
    assert.ok(parsed.nbody >= 6, `expected >= 6 MJCF bodies, got ${parsed.nbody}`);
    assert.ok(parsed.nu >= 5, `expected >= 5 MJCF actuators, got ${parsed.nu}`);
    assert.ok(parsed.mass > 50, `expected MJCF total mass > 50 kg, got ${parsed.mass}`);
  }

  // 5. Evaluate an inter-site methalox flyer through ALL 4 stages simultaneously
  const flyerEval = await evaluateAdf1WithCad(makeInterSiteFlyerAdf1(), {
    includeStep: false,
    includeMeshes: false,
    timeoutMs: 120000,
  });
  assert.equal(flyerEval.ok, true, `flyer errors: ${JSON.stringify(flyerEval.errors)}`);
  assert.ok(flyerEval.stats.v3.links_physics.length === 1);
  assert.ok(flyerEval.stats.v3.structural, 'expected structural evaluation on flyer');
  assert.ok(flyerEval.stats.v3.thermal, 'expected thermal evaluation on flyer');
  assert.ok(flyerEval.stats.v3.propulsion?.has_propulsion, 'expected propulsion evaluation on flyer');
  assert.ok(flyerEval.stats.v3.propulsion.thrust_n === 120_000);
});

test('Full live V3 cross-workstream integration: Orch 2 <-> Orch 3 <-> Orch 4 with clean books on both sites', async (t) => {
  const nightMs = findSiteNightMs('korolev', EPOCH);
  const h = await harness(t, { start: nightMs });
  const dir = h.dir;
  const buggy = h.design('starter-buggy.json');
  const alice = h.player('ALICE');
  h.close();

  const clock = { now: nightMs };
  const store = openStore(dir, 7);
  const runtime = makeMarketRuntime(store.econ);
  const providers = new Map([['jezero', flat], ['korolev', flat]]);
  const world = await makeWorld(store, providers, {
    mode: 'open',
    auto: false,
    now: () => clock.now,
    devPlacement: true,
    areas: new Map(),
    meter: runtime.meter,
    owed: runtime.bankFloor,
    timers: runtime.timers,
    socket: runtime.socket,
    lessor: runtime.lessor,
    delivery: runtime.delivery,
    energyDelivery: runtime.energyDelivery,
    ownerChanged: runtime.ownerChanged,
  });
  runtime.attach(world);
  const books = makeBooks(store.econ, world);

  t.after(async () => {
    await closeOrch4();
    await closeOrch3();
    await closeOrch2();
    await closeOrch1();
    world.close();
    store.close();
  });

  // Grant land and seed machines on both Jezero & Korolev
  world.land.grant(alice, 'jezero', { pos: [0, 0], side_m: 150 });
  world.land.grant(alice, 'korolev', { pos: [0, 0], side_m: 150 });

  const refinery = make('jez-refinery', alice, buggy, { pos: [5, 5], time: clock.now, site: 'jezero', battery_Wh: 0 });
  refinery.state.stock = { oxygen: 20_000, methane: 6_000, water: 1_500 };
  refinery.stock_mJ = { oxygen: 30_000_000_000, methane: 330_000_000_000, water: 15_000_000 };

  const flyer = make('jez-flyer-1', alice, buggy, { pos: [0, 0], time: clock.now, site: 'jezero', battery_Wh: 500 });
  const jezRover = make('jez-rover-1', alice, buggy, { pos: [20, 15], time: clock.now, site: 'jezero', battery_Wh: 1500 });
  const korRover = make('kor-rover-1', alice, buggy, { pos: [30, 0], time: clock.now, site: 'korolev', battery_Wh: 2000 });
  world.add([refinery, flyer, jezRover, korRover], clock.now);

  // Mount ALL 4 V3 modules via mountV3Api (automatically runs wireV3CrossLinks!)
  const app = express();
  const passthrough = (_req, _res, next) => next();
  const stubReads = { admit() {}, spend() {}, run(_req, fn) { return fn(); } };
  mountV3Api(app, {
    stage: world,
    store,
    game: { get() { throw new Error('unused'); } },
    reads: stubReads,
    auth: passthrough,
    optional: passthrough,
    visitor: passthrough,
    player: () => alice,
    limit: () => passthrough,
    parse: express.json(),
    parseDesign: express.json(),
    env: { ADF_THERMAL_AUTO: 'off' },
  });

  // Re-calling wireV3CrossLinks must be idempotent (no duplicate listeners)
  assert.equal(wireV3CrossLinks(world, store), false);

  const bridge = getPhysicsBridge(world);
  const thermal = getWorldThermal(world);
  const flights = getFlightManager(world, store);
  assert.ok(bridge && thermal && flights, 'expected all 3 live runtime managers mounted');

  // Register a mock Linux x86_64 MuJoCo worker on the bridge
  const mockWorker = makeMockWorkerAdapter('worker-linux-1', 'x86_64');
  bridge.registerWorker({
    worker_id: 'worker-linux-1',
    arch: 'x86_64',
    adapter: mockWorker.adapter,
  });

  // --- Cross-Link 1: Orch 2 (MuJoCo checkpoint) -> Orch 3 (waste_heat_mJ) + world.v3 ('actuate') ---
  thermal.tick(clock.now);
  thermal.setThingTemp('jez-rover-1', 280); // above survival heater setpoint so heater stays off
  thermal.setThingTemp('jez-flyer-1', 280);
  const jezTempBefore = thermal.machineThermal('jez-rover-1', clock.now).thermal.temp_K;

  await bridge.openBubble({
    site: 'jezero',
    arch: 'x86_64',
    machines: [{ id: 'jez-rover-1' }],
  });

  const ckptStart = clock.now;
  clock.now += 60_000;
  // Emit valid MuJoCo checkpoint with 180 kJ electrical draw + 150 MJ waste heat + voxel dig
  mockWorker.emitCheckpoint({
    type: 'bubble_checkpoint',
    bubble_id: bridge.getBubbleForMachine('jez-rover-1').bubble_id,
    arch: 'x86_64',
    model_hash: 'sha256:model-x86_64',
    tick_start: 0,
    tick_end: 15_000,
    t_start_ms: ckptStart,
    t_end_ms: clock.now,
    initial_state_hash: 'sha256:state-0',
    final_state_hash: 'sha256:state-1',
    machines: [
      {
        id: 'jez-rover-1',
        status: 'ok',
        root_pos: [21.5, 0.65, 15.2],
        root_quat: [1, 0, 0, 0],
        joint_q: [0, 0, 0],
        elec_draw_mJ: 180_000_000,
        waste_heat_mJ: 150_000_000_000,
        payload: { soil_kg: 3.5 },
      },
    ],
    voxel_edits: [
      { op: 'dig', spec: { shape: 'box', min: [21.0, -0.4, 15.0], max: [21.5, 0.2, 15.5] } },
    ],
  });

  // Tick thermal at Jezero: wireV3CrossLinks should have auto-ingested 150 MJ waste heat!
  thermal.tickSite('jezero', clock.now);
  const jezTeleAfter = thermal.machineThermal('jez-rover-1', clock.now);
  assert.ok(
    jezTeleAfter.thermal.temp_K > jezTempBefore + 10,
    `expected Orch 2 -> Orch 3 cross-link to warm jez-rover-1 (${jezTempBefore.toFixed(1)} K -> ${jezTeleAfter.thermal.temp_K.toFixed(1)} K)`,
  );
  assert.equal(jezTeleAfter.thermal.cum_settled_mJ, 0, 'warm jez-rover-1 should settle 0 survival heat mJ');

  // Verify ONLY elec_draw_mJ (180_000_000 mJ) entered econ_meter under 'actuate'; waste_heat_mJ NEVER enters econ_meter!
  const jezMeters = new Map(store.econ.meterRows('jezero').map((r) => [r.kind, r.mJ]));
  assert.equal(jezMeters.get('actuate'), 180_000_000);
  assert.equal(jezMeters.get('heat') ?? 0, 0);

  // --- Cross-Link 2: Orch 3 Korolev night survival heating -> world.v3 ('heat') ---
  for (let i = 0; i < 12; i++) {
    clock.now += 300_000;
    thermal.tickSite('korolev', clock.now);
  }
  const korTele = thermal.machineThermal('kor-rover-1', clock.now);
  assert.ok(korTele.thermal.cum_settled_mJ > 0, 'expected Korolev night survival heater settlement');
  const korHeatRows = [...store.econ.meterRows('korolev')].filter((r) => r.kind === 'heat');
  assert.equal(
    korHeatRows.reduce((s, r) => s + r.mJ, 0),
    korTele.thermal.cum_settled_mJ,
  );

  // --- Pre-Flight Conservation Audit: books.check() MUST be clean before Jezero -> Korolev launch ---
  const preFlightAudit = books.check({ time: clock.now });
  assert.deepEqual(preFlightAudit.violations, [], `pre-flight books.check() violations: ${JSON.stringify(preFlightAudit.violations)}`);
  assert.equal(preFlightAudit.sites.jezero.verdict, 'clean');
  assert.equal(preFlightAudit.sites.korolev.verdict, 'clean');

  // --- Cross-Link 3: Orch 4 (Methalox launch Jezero -> Korolev) <-> Orch 2 (bubble detach + flyer_landed) & Orch 3 (thermal) ---
  flights.registerFlyer('jez-flyer-1', makeInterSiteFlyerAdf1());
  const flyerBubble = await bridge.openBubble({
    site: 'jezero',
    arch: 'x86_64',
    machines: [{ id: 'jez-flyer-1' }],
  });
  assert.equal(bridge.getBubbleForMachine('jez-flyer-1')?.bubble_id, flyerBubble.bubble_id);

  // Refuel from Jezero refinery at exact O/F = 3.5 within geometric tank capacity & load 500 kg water cargo
  flights.refuel({
    owner: alice,
    flyerId: 'jez-flyer-1',
    sourceId: 'jez-refinery',
    lox_kg: 10_150,
    ch4_kg: 2_900,
    nowMs: clock.now,
  });
  flights.loadCargo({
    owner: alice,
    flyerId: 'jez-flyer-1',
    sourceId: 'jez-refinery',
    cargo: { fluids: { water: 500 } },
    nowMs: clock.now,
  });

  const landedEvents = [];
  bridge.events.on('flyer_landed', (ev) => landedEvents.push(ev));

  // Async pre-launch detach (used by HTTP/MCP launch routes) settles bubble before inFlight flips to true
  await flights.prepareLaunch({ owner: alice, flyerId: 'jez-flyer-1' });
  assert.ok(
    mockWorker.rpcs.some((r) => r.type === 'bubble_hibernate' && r.bubble_id === flyerBubble.bubble_id),
    'expected pre-launch prepareLaunch to trigger Orch 2 bubble_hibernate via wireV3CrossLinks',
  );
  assert.equal(
    bridge.getBubbleForMachine('jez-flyer-1'),
    null,
    'expected flyer to be completely unbound from origin bubble BEFORE launch flips inFlight=true',
  );
  assert.equal(
    Boolean(world.v3.getMachineSnapshot('jez-flyer-1', clock.now).thing.inFlight),
    false,
    'inFlight must still be false until bubble detach settles and launch commits',
  );

  // Launch Jezero -> Korolev [40, -30]
  const launch = flights.launch({
    owner: alice,
    flyerId: 'jez-flyer-1',
    toSite: 'korolev',
    toPos: [40, -30],
    nowMs: clock.now,
  });
  assert.equal(launch.from_site, 'jezero');
  assert.equal(launch.to_site, 'korolev');
  assert.equal(world.v3.getMachineSnapshot('jez-flyer-1', clock.now).thing.inFlight, true);

  // Advance clock past arrival and tick flights
  clock.now = launch.arrives_at + 1000;
  // With ADF_THERMAL_AUTO off, a landing must not settle survival heat for bystanders at the
  // destination: the idle Korolev rover's battery and the Korolev heat meter stay put.
  const korHeatSum = () => store.econ.meterRows('korolev').filter((r) => r.kind === 'heat').reduce((s, r) => s + r.mJ, 0);
  const bystanderBatteryBefore = world.v3.getMachineSnapshot('kor-rover-1', clock.now).battery_mJ;
  const korHeatBefore = korHeatSum();
  const bystanderSettledBefore = thermal.getEntry('kor-rover-1')?.cum_settled_mJ;
  const arrival = flights.tickFlights(clock.now);
  assert.equal(arrival.completed.length, 1);
  assert.equal(
    world.v3.getMachineSnapshot('kor-rover-1', clock.now).battery_mJ,
    bystanderBatteryBefore,
    'landing with ADF_THERMAL_AUTO off must not drain an idle bystander battery',
  );
  assert.equal(korHeatSum(), korHeatBefore, 'landing with ADF_THERMAL_AUTO off must not meter heat at Korolev');
  assert.equal(thermal.getEntry('kor-rover-1')?.cum_settled_mJ, bystanderSettledBefore);

  // Verify flyer landed cleanly at Korolev with 100% conserved cargo, emitted `flyer_landed`,
  // and reads its thermal state at Korolev lazily (no site-wide tick with the auto loop off)
  const landedSnap = world.v3.getMachineSnapshot('jez-flyer-1', clock.now);
  assert.equal(landedSnap.siteId, 'korolev');
  assert.deepEqual(landedSnap.state.pos, [40, -30]);
  assert.equal(Boolean(landedSnap.state.in_flight), false);
  const flyerSummary = flights.getFlyerSummary('jez-flyer-1', clock.now);
  assert.equal(flyerSummary.cargo.fluids.water, 500);
  assert.equal(landedEvents.length, 1);
  assert.deepEqual(landedEvents[0], {
    machine_id: 'jez-flyer-1',
    site: 'korolev',
    pos: [40, -30],
  });
  const landedThermal = thermal.machineThermal('jez-flyer-1', clock.now);
  assert.equal(landedThermal.site, 'korolev');
  assert.equal(thermal.getEntry('jez-flyer-1')?.site, 'korolev', 'expected a lazy read to move the flyer thermal entry to Korolev');
  assert.equal(korHeatSum(), korHeatBefore, 'a thermal read must not settle heat');

  // --- Post-Flight Conservation Audit: books.check() MUST be clean on BOTH Jezero & Korolev (with cross-site battery relocation)! ---
  const audit = books.check({ time: clock.now });
  assert.deepEqual(audit.violations, [], `post-flight books.check() violations: ${JSON.stringify(audit.violations)}`);
  assert.equal(audit.sites.jezero.verdict, 'clean');
  assert.equal(audit.sites.korolev.verdict, 'clean');
});
