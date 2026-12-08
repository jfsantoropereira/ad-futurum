# Launch Visuals, Starship V3 & On-Demand Salvo Contract

Frozen Phase 0 interface contract shared across Wave 1 and Wave 2 orchestrators on branch `feat/launch-visuals-v3`.

---

## 1. Canonical Starship V3 Kit (`client/src/gfx/starshipV3.js`)

Single source of truth for Starship V3 visuals across Starbase, Factory, Space, and Mars. Every lit material uses `toon()` from `client/src/gfx/toon.js` (stylised painted look, never PBR chrome/bloom).

### Dimensions (V3 Mars Standard)
- `STARSHIP_V3.R = 4.5` m (9 m diameter)
- `STARSHIP_V3.SHIP_H = 52.1` m (skirt bottom `y = 0` to nose tip `y = 52.1`)
- `STARSHIP_V3.BOOSTER_H = 72.3` m (engine nozzle exits `y = 0` to hot-stage ring `y = 72.3`)
- `STARSHIP_V3.STACK_H = 124.4` m
- `STARSHIP_V3.NOSE0 = 38.4` m (tangent ogive start)
- `STARSHIP_V3.BAY = { y0: 21.0, y1: 38.4, innerR: 4.15, doorHalfRad: 1.08 }` (leeward `-Z` side in ship frame, matching the 8 m × 17.24 m cargo bay)
- `STARSHIP_V3.DOCK_PORT = { y: 31.2, z: -4.55 }` (leeward flush QD / orbital refueling docking interface)
- `STARSHIP_V3.CATCH_PINS = { y: 41.2, x: 4.75 }` (ship catch fittings just below forward flaps)
- `STARSHIP_V3.LEG_CLEARANCE = 1.9` m (deployed Mars legs extend from `y = 0` down to `y = -1.9` so landed ship rests on feet at `y = -1.9` or lifted `+1.9` above ground)

### Local Ship Frame
- `+Y`: nose up (`y = 0` = skirt bottom edge / nozzle exit plane)
- `+Z`: windward (black hexagonal heat-shield belly)
- `-Z`: leeward (bare stainless steel, raceways, payload bay door, orbital refueling QDs)
- `+X / -X`: starboard / port flap axis (aft flaps 180° apart, 17 m tip-to-tip; forward flaps shifted leeward ~22°, ~136° apart)

### Required Exports
```js
export const STARSHIP_V3 = { ... };
export function buildShipV3Geometry(opts);       // { variant: 'cargo'|'tanker'|'depot', lod: 'hero'|'mid'|'lite', engines: true, bayCutout: false } -> THREE.BufferGeometry (merged vertex-colored)
export function buildBoosterV3Geometry(opts);    // { lod: 'hero'|'mid'|'lite', engines: true } -> THREE.BufferGeometry
export function createShipV3Rig(opts);           // { variant, lod, legs, bayCutout, flood } -> { group, joints: { fwdFlaps: [L, R], aftFlaps: [L, R], legs: [...], raptors: { sl: [...], vac: [...] }, dockPort, bayOrigin }, setFlaps(fwdRad, aftRad), setLegs(t01), dispose() }
export function createBoosterV3Rig(opts);        // { lod, flood } -> { group, joints: { gridFins: [rudder, port, stbd], raptors }, setGridFins(pitchRad, yawRad), dispose() }
export function createStackV3Rig(opts);          // stacked booster + ship with separate ship/booster sub-groups for hot-staging separation
```

---

## 2. Starbase V3 Pad Anchors (`client/src/scenes/starbase/site.js`)

`createSite(slice)` returns `{ group, concrete, trenchFloor, lamps, pads }` (keeping existing fields backward-compatible), where `pads` is an array of two finished V3 pad descriptors (`[padA, padB]`, Pad 2 = `pads[1]` primary active pad, Pad 1 = `pads[0]` twin V3 pad for rapid tanker cadence):

```js
pad = {
  id: 'pad1' | 'pad2',
  mountWorld: THREE.Vector3,      // scene world coords of OLM deck center (where Booster y=0 sits)
  towerWorld: THREE.Vector3,      // scene world coords of tower base center
  armHeading: number,             // radians, tower -> mount direction
  trenchHeading: number,          // radians, bidirectional flame diverter exhaust axis
  deckY: number,                  // OLM deck height above ground (m)
  catchY: number,                 // chopstick catch height (m)
  chopsticksGroup: THREE.Group,   // movable carriage+arms group for live catch animation
  sqdArmGroup: THREE.Group,       // rotatable ship quick-disconnect arm
  setChopsticks(y, openRad),      // sets carriage altitude and arm spread
  setSqdRetract(t01),             // 0 = attached to ship, 1 = retracted clear for liftoff
  stackGroup: THREE.Group | null, // static parked stack (hidden during active launch animation)
}
```

---

## 3. Shared 5-Minute (300 s) Hybrid Mission Timeline (`client/src/scenes/space/missionProfile.js`)

Single source of truth for pacing across Starbase, Space (`#/space`, `#/space/earth`, `#/space/mars`), and Mars scenes:

- `TRANSIT_DEFAULT_S = 300` (5 minutes; scales cleanly if `lands_at_ms - launched_at_ms` differs).
- Phases (normalized `u = clamp((now - launched_at) / duration, 0, 1)` mapped to 300 s):
  1. `launch` (`0..45 s`, `u ∈ [0, 0.15]`):
     - `0..22 s`: Real-time Pad 2 deluge, 33-Raptor ignition, trench plume, liftoff & pitchover.
     - `22..32 s`: Hot-staging through V3 truss & stage separation.
     - `32..45 s`: Time-lapse booster boostback, 3-fin descent, 13→3 landing burn & Mechazilla chopstick catch.
  2. `refuel` (`45..105 s`, `u ∈ [0.15, 0.35]`):
     - `45..65 s`: Time-lapse rapid multi-tanker launches from Pad 1 & Pad 2 into LEO.
     - `65..95 s`: Real-time leeward-to-leeward tanker docking highlight (probe/drogue capture, RCS ullage settling, propellant transfer, undock) + background tanker cycling.
     - `95..105 s`: Tanker de-orbit & Mars Starship departure attitude alignment.
  3. `transit` (`105..240 s`, `u ∈ [0.35, 0.80]`):
     - `105..120 s`: Real-time TMI burn (3 × RVac vacuum plumes in LEO).
     - `120..225 s`: Time-lapse curved heliocentric Earth→Mars transfer arc on `#/space`, with mid-course TCM burn pulse around `175 s` (`u ≈ 0.583`).
     - `225..240 s`: Mars approach & entry-interface alignment.
  4. `edl` (`240..300 s`, `u ∈ [0.80, 1.0]`):
     - `240..260 s`: Real-time hypersonic direct entry (windward heat-shield plasma & ion wake).
     - `260..280 s`: Real-time horizontal belly-flop descent with actively trimmed 4 flaps.
     - `280..295 s`: Real-time header-tank flip burn (3→1 Raptor gimbal, aft flaps folding flush, forward flaps holding drag, 4 legs deploying).
     - `295..300 s`: Propulsive vertical touchdown & radial Martian dust plume → bay door opens on surface.

---

## 4. Transit & Salvo API Contract (Orch 5)

### `GET /api/world` Additions (backward-compatible)
```json
{
  "transits": [
    {
      "ship_id": "...",
      "number": 1,
      "salvo": 1,
      "owner_id": "...",
      "owner": "Callsign",
      "site": "jezero",
      "launched_at": "2026-12-07T20:00:00.000Z",
      "launched_at_ms": 1796673600000,
      "lands_at": "2026-12-07T20:05:00.000Z",
      "lands_at_ms": 1796673900000,
      "spot": 3,
      "target_pos": [1850, -4250]
    }
  ],
  "launch_config": {
    "transit_seconds": 300,
    "cooldown_days": 7
  }
}
```

### Launch Endpoints & MCP Tools
- `POST /api/ships/launch` (auth required; MCP `ships_launch`):
  - Launches all loaded ships (1–3) in the caller's active unlaunched salvo immediately.
  - Refuses `400 nothing_to_launch` if no ship in the active salvo has landable cargo, or `409 launch_cooldown` (with `next_salvo_at`, `next_salvo_at_ms`) if still on cooldown.
  - Sets `launched_at = now`, `lands_at = now + transit_seconds * 1000` on those ships, locks their manifests (`ship_in_transit`), and schedules per-ship arrival landing at `lands_at`.
  - Records player's `next_salvo_at = now + cooldown_days * 86400000`. Once `now >= next_salvo_at`, the player automatically receives a fresh salvo (`salvo + 1`) of 3 empty ships.
- `GET /api/ships` adds `salvo`, `status` (`'loading' | 'in_transit' | 'landed' | 'unused'`), `launched_at`, `launched_at_ms`, `lands_at`, `lands_at_ms`, plus top-level `cooldown: { active, next_salvo_at, next_salvo_at_ms, cooldown_days, transit_seconds }`.
- `PATCH /api/admin/launch-config` (admin key): live updates `cooldown_days` and/or `transit_seconds` in `world_config` without restart.
