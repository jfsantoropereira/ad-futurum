# Ad Futurum V3 Physics & CAD Contract

This document freezes the shared schemas, units, coordinate frames, energy
accounting invariants, server mount seams, and workstream ownership for the V3
physics upgrade (CAD + Isaac Sim compatibility, persistent MuJoCo robotics
bubbles, Mars thermodynamics, and methalox inter-site flyers) while keeping
WebGL client rendering fast and simple.

## 1. Benchmark-Backed Runtime Choices

| Subsystem | Selected Runtime | Measured Proof |
| --- | --- | --- |
| **Parametric CAD Kernel** | `replicad` + `replicad-opencascadejs` (OCCT 8.0 WASM in pooled Node `worker_threads`) | `101 ms` cold init, `774 ms` 6-link rover build, `10⁻¹⁵` B-Rep inertia accuracy (6-axis `MomentOfInertia`), lossless ISO 10303 `.step` verified across OCCT kernels (`5e-7` diff), `239 MB` peak RSS with `.delete()` hygiene |
| **Collision Decomposition** | Tiered: analytical primitives → B-Rep sub-solid hulls (`< 5 ms`, preserves open cavities) → `hullyeah-3d` (832 KB Rust/WASM CoACD) | `477 ms` / `103 MB` RSS vs. `94 s` / `4.3 GB` for native C++ `coacd`; keeps convex hulls ≤ 12 hulls / ≤ 32 verts |
| **Isaac Sim & Robotics Export** | Pure-JS emitter (`shared/export/`) emitting `.usda`, 64B-aligned `.usdz`, `.mjcf.xml`, `.urdf`, `.glb` | `< 15 ms` total, zero native deps; `.usda` & `.usdz` pass **30/30** Pixar `usd-core 26.11` `UsdValidation` checks (`UsdPhysics` + `ArticulationRootAPI` + `DriveAPI`) |
| **Live Mars Physics Engine** | Headless **MuJoCo 4.1** (`mujoco-core==4.1.0` + `numpy`, Python 3.14 worker pool on Linux & Apple Silicon) | `24.4 µs` per 250 Hz step (143× real time) for a 28-DoF rover on a 128×128 crater + 200 voxel boxes; **~480 strict** robots on 32-core Linux + **~150 strict** on M4 Mac mini (**~630 strict / ~880 loose** combined); `0.000%` energy balance error |

## 2. Units, Frames & Client Pose Seam (H1, M5)

- **Authoring JSON (`adf/1`):**
  - All `*rot` fields (`link.rot`, `cad.rot`, `joint.parent_rot`, `joint.child_rot`, `component.rot`): **degrees**, XYZ intrinsic Euler (matching `eulerToMatrix` in `shared/design.js`).
  - `revolute` `limits` and `stowed_q`: **degrees**; `continuous` `stowed_q`: **degrees** (`limits` forbidden).
  - `prismatic` `limits` and `stowed_q`: **metres**.
  - `actuator.stiffness` & `actuator.damping`: **SI per radian** (N·m/rad, N·m·s/rad) for rotary joints, or **SI per metre** (N/m, N·s/m) for prismatic joints. `actuator.damping` is strictly the **actuator servo velocity gain `kv`**, never passive joint damping (`joint.joint_damping`).
  - `actuator.max_effort`: N·m (rotary) or N (prismatic); `actuator.power_w`: W.
- **Runtime (MJCF, 88 B control frame, checkpoint receipts, pose frames):**
  - **SI units**: radians, rad/s, N·m (rotary) and m, m/s, N (prismatic).
  - MJCF is always emitted with `<compiler angle="radian">` and `<option integrator="implicitfast">`.
  - USD exporter emits rotary joint limits in **degrees** and USD `DriveAPI` stiffness/damping scaled by `π / 180` (via `jointToSI(joint).usd_drive`).
- **Coordinate frames:**
  - Every contract-visible frame (JSON, receipts, pose frames, `buildDesignObject`) stays in **ADF Y-up** (`+X` east/forward, `+Y` up, `+Z` south/right) with unit quaternions `[w, x, y, z]`.
  - Exporters and the MuJoCo worker convert internally to/from Z-up using `ADF_TO_ZUP`, `adfVecToZUp`, `zUpVecToAdf`, `adfQuatToZUp`, `zUpQuatToAdf` exported from `shared/v3/contract.js`.
- **Client mesh & pose seam:**
  - `buildDesignObject(adf1)` (Orch 1) returns `{ group, links }` where `links` maps each `link.id` to its `THREE.Object3D` positioned at the link origin in ADF Y-up.
  - Pose frames (Orch 2) stream link poses in `design.links[]` order as `[px, py, pz, qw, qx, qy, qz]` in site ADF Y-up frame.

## 3. Hard Physics, Economy & Protocol Invariants (H2, H3, H4, M1–M7)

1. **No author-supplied mass, inertia, or price:** All link mass/inertia derives deterministically from B-Rep geometry + `shared/materials.js`. Actuator mass derives from `power_w / MOTOR.w_per_kg + max_effort / (MOTOR.nm_per_kg | MOTOR.n_per_kg)` so low-wattage motors cannot claim unbounded torque.
2. **Exact actuator energy & power capping:**
   - Every 250 Hz substep runs in **actuator space** (`data.actuator_force[i]`, `data.actuator_velocity[i]`) under `integrator="implicitfast"`, clamping `|τ| ≤ max_effort` and `|τ·v| ≤ power_w`.
   - `tau_eff = tau_act - kv * (v_next - v_prev)`, `E_mech = tau_eff * 0.5 * (v_prev + v_next) * dt`.
   - Copper stall/holding loss is derived as `hold_loss_W = (1 - η) * power_w * min(1, (|tau_eff| / max_effort)²)`.
3. **Telescoping rounding (zero drift):** Workers never round per 250 Hz substep. They accumulate float64 `cum_elec_J` and `cum_waste_heat_J` inside hashed bubble state and emit `telescopingDelta_mJ(cum_start, cum_end)` on each 1 Hz checkpoint.
4. **Authoritative settlement (`econ_meter` & `books.check()`):**
   - **ONLY `elec_draw_mJ`** settles into `econ_meter` (pre-registered kind `'actuate'`, or `'heat'` for Orch 3 survival heating) via `world.v3.settleMachineDraw()`. **`waste_heat_mJ` never enters `econ_meter`** — it feeds Orch 3's thermal solver only.
   - `bubble_open` includes each machine's `battery_mJ`; when a machine hits 0 mJ the worker enters `brake_hold` (`status: 'browned_out'`). Server sends `bubble_machine_update` on recharge or machine join/leave.
   - Checkpoints carry integer world timestamps (`t_start_ms`, `t_end_ms`), `model_hash`, per-machine `joint_q[]`, `status`, `payload`, and bubble-level `voxel_edits[]` committed in the **same SQLite transaction**. `bubble_voxel_edit` is server→worker only.
   - Idempotency: each checkpoint must satisfy `tick_start === prev.tick_end`, `t_start_ms === prev.t_end_ms`, and `initial_state_hash === prev.final_state_hash`.
5. **Actuator mapping & separate sockets:**
   - Maximum `16` actuators per `adf/1` design (`ADF1_LIMITS.max_actuators`). Actuator slot index = order of actuated joints in `design.joints[]` (`actuatedJoints(design)`), matching MJCF `<actuator>` emission order.
   - External ML control (`50 Hz`, 88 B versioned binary uplink, effective TTL `min(ttl_ms, 100 ms)`) NEVER shares a WebSocket with `20 Hz` WebGL pose streams.
6. **Strict `adf/1` schema:**
   - `"$name"` scalar refs in `design.params` are resolved by `resolveAdf1Params()` before validation and content hashing (no expressions).
   - Unknown keys, `mirror`, `array`, and `stowed` are rejected everywhere (stowing uses `joint.stowed_q` within `limits`).
   - Design kinds: `vehicle`, `machine`, `structure`, `flyer` (no collision with `adf/0` soil-bin `hopper`). Legacy `adf/0` functional parts `wheel`, `motor`, `scoop`, `hopper` are forbidden in `adf/1` (superseded by `wheel_drive`, `joint.actuator`, `scoop_edge`, `hopper_bay`).
7. **Architecture-pinned bubbles & fast lidar:** Bubbles and replay envelopes record `arch` (`x86_64` | `arm64`), `integrator`, and `model_hash` and stay pinned to one architecture. Lidar runs at `20 Hz` (MuJoCo raycast for non-terrain bodies + direct heightmap march for terrain).
8. **Propulsion vs. bubble boundary (M6):** Methalox flights (`flyer` local hops and Jezero ↔ Korolev suborbital transits) run closed-form in `server/world-flights.js`. On launch, a flyer leaves its MuJoCo bubble (`bubble_machine_update`); on landing, it re-enters at the destination site. Thrusters are inert mass inside MuJoCo for v1.

## 4. Frozen Lead-Owned Seams & Parallel Orchestrator Ownership (M5)

Hot files (`package.json`, `shared/materials.js`, `server/econ/store.js`, `server/world-meter.js`, `server/world.js`, `server/api.js`, `server/mcp.js`, `server/index.js`, `server/v3/mount.js`, `shared/v3/pipeline.js`) are owned and frozen by the lead in PR #0. Parallel orchestrators only touch their assigned paths:

| Orchestrator | PR Branch | Owned Paths |
| --- | --- | --- |
| **Orch 1: CAD & Isaac Sim Export** | `feat/cad-usd-isaac-export` | `shared/cad/`, `shared/export/`, `server/v3/orch1-export.js`, `client/src/design/buildMesh.js` |
| **Orch 2: MuJoCo Physics Bubbles & ML Control** | `feat/mars-mujoco-physics-worker` | `physics-worker/`, `server/physics-bridge.js`, `server/v3/orch2-physics.js`, `client/src/scenes/mars/machines.js` |
| **Orch 3: Structural & Mars Thermodynamics** | `feat/structural-and-thermodynamics` | `shared/thermal-materials.js`, `shared/sim/structural.js`, `shared/sim/thermal.js`, `server/world-thermal.js`, `server/v3/orch3-thermal.js` |
| **Orch 4: Methalox Propulsion & Inter-Site Flyers** | `feat/methalox-hoppers-propulsion` | `shared/sim/propulsion.js`, `server/world-flights.js`, `server/v3/orch4-flights.js` |
