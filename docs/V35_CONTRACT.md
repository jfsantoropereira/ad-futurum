# Ad Futurum V3.5 — Realism, Suspension & Vehicle Overhaul: Cross-Stage Contract

This document is the authoritative cross-stage interface contract owned by the top-level orchestrator. Every stage sub-orchestrator and builder must conform to these interfaces so Stages 1–4 compose cleanly without rework.

## Global Invariants & Hard Guardrails
- **Production & Data Safety:** Never touch Jezero, real player accounts, `iohollow`'s unlanded ship, or the 10 Dec public landing window (`phase: "open"`). Keep `ADF_THERMAL_AUTO=korolev`.
- **Accounting Integrity:** Every stage must preserve `books: clean` (`0` violations) on both `jezero` and `korolev` across all unit/integration tests and live runs.
- **Grandfathering:** Existing landed `adf/0` designs & machines on Jezero remain valid, loadable, renderable, and auditable.
- **Scratch Paths:** Store all temporary server data, test `DATA_DIR`s, screenshots, and throwaway Vite builds under `/srv/workspaces/personal/scratch/adf-r4/<stage-or-agent>/`, never in `/tmp` and never via `npm run build` (which overwrites `dist/`). Use `npx vite build --outDir /srv/workspaces/personal/scratch/adf-r4/<name>/dist --emptyOutDir` for build checks.
- **Python Environment:** MuJoCo 4.1.0 lives in `/srv/workspaces/personal/scratch/adf-v3-worker-venv/bin/python`. Run worker tests with:
  `/srv/workspaces/personal/scratch/adf-v3-worker-venv/bin/python -m unittest discover -s physics-worker -p 'test_*.py' -v`
- **Node Tests:** Run with `DATA_DIR=/srv/workspaces/personal/scratch/adf-r4/<name> node --test ...`.

---

## Stage 1 Contract — Smooth 0.25 m 3D SDF Terrain & MuJoCo Parity

### 1.1 Site-Agnostic Terrain/SDF/Rock/MuJoCo Pipeline
Design all SDF storage, meshing, slumping, and physics patch extraction to depend only on a generic site terrain interface:
`{ heightAt(x, z), virginHeightAt?(x, z), materialAt?(x, z), stones?: { scatter(T, tx, tz), obstacles(...) }, voxels }`
so Stage 3's Proving Ground reuses 100% of Stage 1 verbatim without branching or duplicate code.

### 1.2 Sparse 0.25 m Smooth 3D SDF Chunks (`shared/voxels.js`)
- **Constants:**
  - `VOXEL_M = 0.25` (exact match to `terrain.js` `LAT = 0.25` and `shared/ground.js` cell size).
  - `CHUNK_SIZE = 16` (`CHUNK_VOLUME = 4096`, `CHUNK_WORLD_M = 4.0` m; exact 2×2 divisor of 8 m ground tiles & level-0 patches).
  - `SDF_BAND_M = 0.5` m (`2 * VOXEL_M`); quantized signed distance stored in `Int8Array(4096)`:
    - `-127` = deep solid (`<= -0.5 m`), `0` = exact isosurface, `+127` = deep air (`>= +0.5 m`).
    - Convention: `sdf < 0` is solid, `sdf >= 0` is air.
    - Virgin field: `virginSdf(x, y, z) = clamp((y - heightFn(x, z)) / SDF_BAND_M, -1, 1)`.
  - Each edited chunk holds `{ cx, cy, cz, key, rev, sdf: Int8Array(4096), data: Uint8Array(4096), editCount }` where `data` holds `VOXEL_MAT` material IDs (0 = virgin material fallback).
- **Backward-Compatible Wire Format:**
  - `encodeChunkRLE(chunkOrData)` emits **v2** RLE payload encoding both `sdf` (`Int8Array`) and `data` (`Uint8Array`) when given an SDF chunk (version byte `2`).
  - `decodeChunkRLE(bytes)` supports BOTH **v2** (smooth 0.25 m SDF) and legacy **v1** (binary material-only bytes, synthesized into signed distance so any existing DB chunk never crashes).
- **Continuous Surface & CSG Queries:**
  - `sdfAt(wx, wy, wz)` — trilinear interpolation of chunk/virgin SDF in metres.
  - `sdfNormalAt(wx, wy, wz)` — normalized central-difference gradient of `sdfAt`.
  - `columnSurfaceY(x, z)` — sub-voxel accurate zero-crossing of the highest solid-to-air transition at `(x, z)` (falls back to `virginHeightAt(x, z)` when column has no edits).
  - `digRegion(spec)` & `placeRegion(spec)` — smooth signed-distance CSG subtraction (`max(sdf, -brushSdf)`) and union (`min(sdf, brushSdf)`) for `sphere`, `box`, `cylinder`, `strip`, `cone`, and `voxels`.
- **Material-Accurate Slumping:**
  - Loose materials (`DUST`, `LOOSE`, `REGOLITH`, `GRADED`): local bounded relaxation pass settles loose surface slopes toward ~35° angle of repose (`tan(35°) ≈ 0.70`), producing realistic sloped pits and spoil berms.
  - Cohesive/solid materials (`ICE`, `ICE_CEMENTED`, `ROCK`, `CONCRETE`, `PAVED`, `ORE_IRON`, `ORE_SILICA`, `ORE_SULFUR`): preserve steep cuts, vertical walls, 3D overhangs, and tunnels without slumping.

### 1.3 Pure-JS Smooth SDF Mesher (`shared/terrain/sdf-mesher.js` + `client/src/scenes/mars/voxelMesher.js`)
- Export `meshSdfChunk(voxelWorld, cx, cy, cz, opts)` from **`shared/terrain/sdf-mesher.js`** (zero DOM, zero Three.js dependency) using **Surface Nets** (or Marching Cubes) on the `0.25 m` 3D SDF grid (padded by +1 on all 6 sides so adjacent chunks stitch seamlessly).
- Output: `{ empty, origin: [x0, y0, z0], positions: Float32Array, normals: Float32Array, colors: Float32Array, ao: Float32Array, materials: Uint8Array, indices: Uint32Array, indexCount, vertexCount, buildMs }`.
- Normals are continuous SDF central-difference gradients (smooth organic cuts, zero blocky stair-step normals).
- `client/src/scenes/mars/voxelMesher.js` re-exports / wraps `meshSdfChunk` (and keeps compatibility exports like `VOXEL_COLORS`, `AO_CURVE`, `meshChunk` delegating to the smooth SDF mesher).
- Performance target: `< 2.5 ms` mean per complex chunk in Node/browser.

### 1.4 Exact `surface.js` Cel-Shaded Rendering & Geomorphing Preservation (`client/src/scenes/mars/voxels.js`, `terrain.js`)
- **`voxels.js`:**
  - Remove the blocky 0.5 m grid-bevel shader code (`fract(vShade * 2.0)`).
  - Share `terrain.js`'s `surface.js` toon gradient ramp (`terrainRamp`), palette colors, strata texture (`tCol` + `bedShift`) on steep cut walls, polar ice tint (`ADF_POLAR`), night cooling curve (`uSurf.x`), lamp pools, and sky haze (`adfHaze`).
  - GPU mask texture covers edited 4 m SDF columns (`CHUNK_WORLD_M = 4.0`, mask size `512 × 512` = 2048 m × 2048 m window) with clean chunk edge skirts stitching edited SDF chunks into `L=0` heightfield.
- **`terrain.js`:**
  - **Preserve untouched distant terrain geomorphing** (glaciers/ridges/buttes rising smoothly into view as today).
  - Pin `L=0` (`0.25 m`, `morph = 0`) **only** around active vehicle contact rings (`focus` / `contactPoints`) and nearby edited SDF chunks (within SDF LOD radius + 1-chunk skirt ring).
  - Mirror edited top-surface height deltas from SDF chunks into `terrain.js`'s `dig` layer so distant edited pits/berms beyond SDF LOD hand off cleanly with zero floating edges or cracks.

### 1.5 Physics Parity (`shared/terrain/patch.js`, `server/world.js`, `server/physics-bridge.js`, `physics-worker/mjcf_builder.py`)
- Create site-agnostic `extractPhysicsTerrainPatch({ siteId, heightAt, stones, voxels, cx, cz, halfExtentM = 16, stepM = 0.25, minRockRadiusM = 0.10, maxRocks = 256, maxSdfChunks = 32 })` in **`shared/terrain/patch.js`**.
- Returns:
  ```js
  {
    site, origin: [cx, cz], half_extent_m, grid, step_m,
    heights,        // Float32/Array(grid*grid), row-major +Z outer, +X inner, 0.25 m spacing
    rocks: [        // 3D rock colliders from model.stones (down to 10 cm radius)
      { pos: [x, y, z], radii: [sx, sy, sz], rot_rad, tilt_rad, kind, material }
    ],
    sdf_meshes: [   // Exact Surface Nets triangle meshes for edited SDF chunks (ADF Y-up)
      { key, origin: [x0, y0, z0], vertices: [...], faces: [...], material_hint }
    ],
    sdf_masked_columns: [[cx, cz], ...], // 4 m chunk columns where SDF mesh owns collision
    voxel_boxes: [], // legacy compat (empty or fallback)
    edited_chunks: [...],
  }
  ```
- In `physics-worker/mjcf_builder.py`:
  - Build exact `0.25 m` `<hfield>` (`129×129` for 32 m patch or `257×257` for 64 m proving patch). For heightfield samples inside `sdf_masked_columns`, depress the hfield cell below the SDF mesh floor (`minY - 0.5`) so the static BVH `<mesh>` collider is the sole authoritative surface in edited columns (enabling true overhangs/tunnels with zero double-collision!).
  - Build static MuJoCo `<mesh>` colliders (`group="1"`, MuJoCo 4.1 automatic BVH) for every entry in `sdf_meshes` (converting ADF Y-up vertices to Z-up via `adf_vec_to_zup`, preserving outward winding!).
  - Build static rock `<geom type="ellipsoid" group="1"/>` (or `<geom type="box"/>` for flat slabs `kind === 2`) from `rocks[]` with exact `pos`, `radii`, yaw/tilt quaternion, and Mars rock friction!

---

## Stage 2 Contract — `adf/1` Suspension Standard & Mandatory MuJoCo Execution

### 2.1 `adf/1` Suspension, Linkages & Tire Schema (`shared/v3/contract.js`, `physics-worker/mjcf_builder.py`, `shared/export/*`)
- **Joint fields added to `ALLOWED_JOINT_KEYS`:**
  - `joint_stiffness`: finite number `>= 0` (SI: N·m/rad rotary, N/m prismatic; passive spring rate).
  - `springref`: finite number (authoring units: degrees rotary, metres prismatic; neutral spring angle/length).
  - `armature`: finite number `>= 0` (SI reflected inertia; stabilizes suspension & drive gears).
  - `joint_damping`: already in allowlist — ensure MJCF `<joint damping="..."/>` always emits it (and validate finite `>= 0`).
- **Top-level `equality` array added to `ALLOWED_DESIGN_KEYS`** (optional, max 32 entries):
  - `{ type: 'connect', body1, body2, anchor: [x, y, z], solref?: [tc, dr], solimp?: [...] }` (ball-joint closed-loop linkage in `body1` local frame, ADF Y-up).
  - `{ type: 'joint', joint1, joint2, polycoef: [c0, c1, c2, c3, c4], solref?, solimp? }` (kinematic coupling: e.g., rocker-bogie differential `[0, -1, 0, 0, 0]`, Ackermann steering ratio).
  - `{ type: 'weld', body1, body2, relpose?, solref?, solimp? }` (optional rigid loop closure).
- **Wheel / tire compliance on `wheel_drive` components (`ALLOWED_COMPONENT_KEYS`):**
  - `friction`: `[sliding, torsional, rolling]` or positive number (default Mars regolith `[0.85, 0.02, 0.015]`).
  - `tire_stiffness` / `tire_damping` (optional finite numbers `> 0`, mapped to MuJoCo `solref` / `solimp` compliant contact on wheel geoms).
- All exporters (`shared/export/mjcf.js`, `urdf.js`, `usd.js`) and `physics-worker/mjcf_builder.py` faithfully emit these fields.

### 2.2 Mandatory `adf/1` for New Vehicles (`server/designs.js`, `server/play.js`)
- `design_validate` and `design_save` reject any new submission with `kind === 'vehicle'` and `format !== 'adf/1'` with clear error + hint to use `adf/1` with suspension joints.
- Existing `adf/0` designs already saved in SQLite or landed on Jezero remain grandfathered (read/load/audit/render intact).
- Update MCP `guide` and `catalog` with concise, working `adf/1` suspension templates (rocker-bogie differential, double-wishbone/trailing-arm spring-damper, Ackermann steering, excavator boom/stick/bucket).

### 2.3 Mandatory MuJoCo Execution for `program_set` (`server/world.js`, `server/physics-bridge.js`, `physics-worker/bubble.py`)
- For `adf/1` vehicles, `program_set` (`go_to`, `drive`, `dig`, `dump`, `grade`) MUST execute via live MuJoCo 4.1 bubbles managed by `physics-bridge.js` — never V2 kinematic teleport/interpolation.
- Lifecycle: auto-wake bubble on program start -> stream 20 Hz poses -> settle 1 Hz checkpoints via `stage.v3.settleBubbleCheckpoint` (energy draw + SDF edits + payload + pose) -> auto-hibernate when parked/charging/idle.
- Genuine physical failure states from MuJoCo (`stalled`, `high_centered`, `tipped`, `browned_out`) propagate back into the machine's program state so `on` fallback handlers or program stop trigger authentically.
- Grandfathered Jezero `adf/0` machines keep their existing safe execution path so Jezero's economy and `books: clean` remain undisturbed.
- Vehicles collide with each other (`shared/v3/worker-protocol.js` `BUBBLE_CLUSTERING`): machines of a site that come within 18 m of each other run in one shared bubble (at most 6; on a 64 m patch around their centroid) and collide in MuJoCo; a shared bubble splits only after its machines have been more than 34 m apart for 10 s (at once past 48 m). Vehicles on a bubble's patch that it does not simulate (parked, or hibernated) go in as static boxes at their world pose and footprint (`bubble_open.parked`); one that wakes beside a running bubble joins it.
- A pose the world refuses (a machine clipping a vault or someone else's land, `409 blocked`) is not retried silently: the machine settles at the farthest pose on its way that the world takes, the bubble is rebuilt from the world and driven on at once, a second refusal without a metre of progress puts a side step round the blocker before the leg, and the third ends the step with stop reason `blocked` (`no_entry` for land, `no_rights` for a refused dig), with `detail` `{ at, refused_pos, refusal, attempts, blocker: { id, kind, distance_m }, target }`, so an `on: { blocked: [...] }` fallback runs. The MCP `machine_ml_endpoint` answer and `GET /api/v3/bubbles` show `blocked` (and each bubble's `parked` proxies).
- A program step whose bubble is not running (hibernated by a refusal, a settle backlog or a failed rebuild) is woken again by the bridge every 5 s, backing off 2 s to 60 s while wakes fail.

### 2.4 Articulated 20 Hz Client Rendering (`client/src/scenes/mars/machines.js`, `client/src/design/buildMesh.js`)
- Render `adf/1` machines as true multi-link hierarchies (each link as a named child `THREE.Group`).
- Consume `/ws/v3/poses/:site` (20 Hz) with smooth interpolation to drive root pose + every link/wheel/suspension/arm/scoop transform directly from MuJoCo state.

---

## Stage 3 Contract — Proving Ground (MCP + Interactive Web UI) & Prod Deploy

### 3.1 100% Stage 1 Engine Reuse (`shared/terrain/proving-ground.js`)
- Define a deterministic `createProvingGroundSite()` provider exposing the exact Stage 1 terrain interface (`heightAt`, `materialAt`, `stones`, `voxels`) over a `64 m × 64 m` Mars course (`step_m = 0.25`, `257×257` hfield, Mars gravity `3.721 m/s²`, Mars regolith/ice friction):
  1. **Settle Pad:** flat Mars pad for static sag, ground clearance, belly-scrape, and oscillation check.
  2. **Boulder & Mogul Field:** 10–30 cm 3D rock colliders + staggered cross-axle moguls.
  3. **Slopes & Handling:** 15° & 25° Mars ramps + turning pad (real speed, turning radius, Wh/km).
  4. **SDF Dig Bank:** `0.25 m` smooth 3D SDF regolith bank (slumps ~35°) AND polar ice/ice-cemented wall (holds steep overhang) for excavator/grader/miner verification.
- Uses Stage 1's exact `extractPhysicsTerrainPatch`, `meshSdfChunk`, `surface.js` cel-shaded shaders, `mjcf_builder.py`, and `bubble.py` — zero separate physics or render path.

### 3.2 Headless `design_prove` MCP Tool & `can_ship` Gate (`physics-worker/proving.py`, `server/v3/proving.js`)
- Worker RPC `proving_run` executes headless MuJoCo at max speed (~20×+ real-time, `< 2 s` wall-clock), concurrency-capped (e.g., semaphore max 2) so live site bubbles are never starved.
- Returns structured pass/fail metrics (`settle`, `boulders_moguls`, `slopes_handling`, `dig_bank`), compact replay trace, and preview image links/angles.
- Persists proof status keyed by design `content_hash` + proving course version. For `kind === 'vehicle'`, `can_ship: true` requires a passing `design_prove` matching the current `content_hash`; `manifest_add` enforces `can_ship === true`.

### 3.3 Interactive Web UI "Proving Ground" Tab (`client/src/scenes/proving/`)
- Route `#/proving` (plus minimal top-level nav tab) obeying `AGENTS.md` UI rules (IBM Plex Mono 11px uppercase, hairlines, `--ink`/`--dim`/`--line`/`--accent`).
- Pick any saved vehicle design (player's or agents'), spawn live on the Stage-1-powered 3D Mars proving track, drive/operate live (WASD/touch + boom/scoop controls + live per-wheel contact, suspension travel, torque, power HUD), or replay the design's latest proof run.

---

## Stage 4 Contract — Parallel `adf/1` Vehicle Rebuild + Glacier-Wall 15-Agent Korolev Trial (Live)
- Runs strictly **after Stages 1–3 are deployed live to `https://adfuturum.space`** and verified `books: clean`.
- Clean slate for legacy rigid `adf/0` seed vehicles (`content/season0/`) and paused Korolev trial accounts/ships/things (preserving Jezero, real players, `iohollow`, 10 Dec `phase: open`, and 3 Korolev `PUBLIC` reactors).
- Parallel `adf/1` vehicle factory (6 archetypes) iterating live through `design_validate` -> `design_prove` -> `design_preview`.
- Glacier-wall Korolev landing cluster: 15 flat driveable spots (`0..14`) + 3 `PUBLIC` reactors beside Korolev's glacier cliff + re-framed camera visually confirmed on `https://adfuturum.space/#/mars/korolev`.
- 15 fresh isolated agents (5× `gpt-6.2-sol`, 5× `claude-opus-5-5`, 5× `gemini-4-neon`), ≥ 90% Ship 1 fill with `can_ship: true` `adf/1` vehicles, landed on Korolev (`phase: "open"`), `books: clean`, live MuJoCo bubbles, Sol-0 activation, and 30-min comparison loop scheduled.
