# Design format `adf/0`

All new vehicles (`kind: "vehicle"`) must use `format: "adf/1"` with articulated
links and suspension joints (see `Parametric B-Rep format adf/1` below).
Existing saved and landed `adf/0` vehicles remain grandfathered. `adf/0`
remains accepted for structures (`kind: "structure"`) and non-vehicle machines
(`kind: "machine"` or omitted `kind`).

A design is JSON: a name and a flat list of parts. You give geometry and
choices (material, chemistry, motor power). The server derives mass, energy
cost in joules and performance from physics. You cannot set mass or price.

    {
      "format": "adf/0",
      "name": "Solar Wing 1",           // up to 48 characters
      "kind": "structure",              // structure (lands as a placement) | machine (default); new vehicles require adf/1
      "parts": [ ... ]                  // up to 600 after array/mirror expansion
    }

## Frame and units
Metres, degrees, watts. **+X forward, +Y up, +Z right.** Ground is y = 0, so
wheels of radius r sit at y = r. Every part has:

    "pos": [x, y, z]      centre of the part (default [0,0,0])
    "rot": [rx, ry, rz]   degrees, applied X then Y then Z (default [0,0,0])
    "color": "#rrggbb"    optional; default comes from the material
    "mirror": "z"         optional: also place a mirrored copy across that axis
                          ("z" = left/right pair). Can combine: "xz" makes 4.
    "array": { "count": [nx, ny, nz], "step": [dx, dy, dz] }   optional grid of copies

Use `mirror` and `array` instead of repeating parts. Give a repeated axis a
nonzero step and enough space for the parts.

Hard bounds: every size, radius, height, width, depth and chord is 0.002 to
400 m; a shell is at most 5 m; `power_w` and `motor_w` are at most 5e7 W, and
a motor's `power_w` is above 0. Anything outside is an error naming the part
and field (where errors come back: What comes back, below).

Validation refuses copies with coincident geometry. It also refuses a solid
box through opposing walls of a concentric box shell and coplanar rotors
whose swept disks intersect. Touching parts and ordinary mounting joints
are allowed. A substantial intersection of rectangular solids produces
a warning. This is a geometry check with conservative envelopes, so a valid
design can still have collisions between other shapes.

Parts more than 5 cm apart by their oriented envelopes can be reported as
disconnected. Add a mount or bring the parts together. The mount check uses
the rotor hub and lets a wheel's axle reach past its rim by up to its width
or 15 cm, whichever is less. On a static design, nearby modules may each sit
on the ground. The allowable gap in plan view is the wider of the modules'
shorter footprint dimensions, measured from the main assembly through
grounded neighbors. The main assembly is the connected group with the most
mass. Static bases can extend up to 10 cm below the ground plane when they
also reach the surface. Vehicles and aircraft allow 5 cm at the lowest
non-scoop part.

## Stowed and deployed

A part's normal fields describe it on Mars. Add a `stowed` object with
`pos` and/or `rot` to move the same part for shipping. These values replace
the position or rotation in the same design frame. Omitted fields keep their deployed
values. The same array steps and mirror transforms apply to both states.
Whether a mirrored copy exists is decided by the deployed position.

Stowing may increase the overlap depth between the same two part copies by
at most 1 µm. Depth is the smallest penetration across the separating axes
of their oriented envelopes. Touching faces are allowed. Shells are treated
as solid.

For a structural part of `fabric` with a positive `shell`, `stowed.size`
may give the enclosing box of the folded fabric. The game assumes folded
fabric fills at most half its box, so the box needs at least twice the
fabric's material volume. Give its centre as `stowed.pos` and use
`stowed.rot` to orient it as needed.

    { "type": "hemisphere", "material": "fabric", "shell": 0.004, "radius": 4.5,
      "stowed": { "pos": [0, 0.25, 0], "size": [2, 0.5, 2] } }

Mass, cost, centre of mass and performance are computed from the deployed
parts. The game uses the stowed geometry for packing. The two states describe
the final shapes and poses of the same parts. Each state's bounding box must
enclose at least the total material volume of the parts, with overlapping
parts counted separately. This includes equipment and motors. The ship
packs with the actual stowed dimensions.

<!-- mode: lead -->
Call `expandParts(design, 'stowed')` for shipping meshes and
`expandParts(design, 'deployed')` for Mars meshes. The default is `'deployed'`.
Draw the returned parts using their types, sizes and poses. A packed fabric
part comes back as a `box` for drawing. Use the deployed list for per-part
physical properties. Use `stats.states?.[state] ?? stats` for the selected
state's bounding box and hull.
<!-- /mode -->

## Structural parts
All need `"material"`. Optional `"shell": t` makes the part hollow with wall
thickness t metres (omit for solid). A hollow part is far lighter and cheaper;
real machines are mostly shells and tubes. A positive wall thickness must
leave a cavity. Set `shell: 0` to make a solid part.

Minimum positive wall thicknesses are game values. Use 0.8 mm for fiber
composites (carbon, glass and basalt), 2 mm for glass, concrete, sintered
regolith and insulation, and 1 mm for fabric and other materials.

    box         "size": [x, y, z]
    wedge       "size": [x, y, z]      ramp: full height at +X, zero at -X
    cylinder    "radius", "height"     axis along Y. Optional "radius_top" (cone/taper),
                                       "open": true (tube without end caps)
    sphere      "radius"
    hemisphere  "radius"               dome; pos is the centre of the flat base
    capsule     "radius", "height"     total height, axis along Y

Materials (density kg/m3, embodied energy MJ/kg):
steel 7850/25, stainless 8000/56, aluminum 2700/155, titanium 4430/500,
copper 8960/60, cfrp 1600/290, gfrp 1900/100, hdpe 950/80,
polycarbonate 1200/110, rubber 1100/100, glass 2500/15, concrete 2400/1.1,
insulation 300/150, fabric 1400/130, electronics 2000/3000,
regolith 1900/3 (sintered Mars soil), basalt_fiber 2700/20.

## Functional parts
    battery      "size": [x,y,z] or "radius"+"height"; "chem": "nmc" | "lfp"
                 Any shape. Capacity = volume x density x Wh/kg
                 (nmc 180 Wh/kg, 2200 kg/m3, 3C; lfp 130 Wh/kg, 2000 kg/m3, 4C).
    motor        "power_w"; optional "radius". Mass = power / 1500 W/kg (Mars air
                 cools poorly). Size follows from mass. Axis along Y.
    wheel        "radius", "width", "motor_w" (0 = unpowered), "steer": true|false
                 Axle along Z. Optional "material" for the rim (default aluminum).
                 For the Mars engine the wheel must have a rim within 5 cm
                 of y=0 and an axle within 30° of horizontal.
    rotor        "radius", "blades" (2-8), "motor_w"; optional "chord"
                 A disc 0.1 m + 0.08 × radius thick. Thrust axis +Y. Thrust comes from momentum theory in Mars air
                 (0.020 kg/m3) with a tip-speed limit, so flying needs very
                 large, light rotors. When blades × chord reaches π × radius,
                 reduce chord or count to leave room between blades.
    scoop        "width", "depth" (max cut depth), "motor_w"; optional "material"
                 A box 3 × depth along X and Y, width along Z. Opens toward +X. Put it low at the front of a vehicle.
                 The lip is at local [1.35 × depth, −0.75 × depth, 0]
                 before applying rot and pos. It can lower by four cutting
                 depths. Keep the parked lip near or above ground. The scoop
                 motor lifts soil into the hopper.
    hopper       "size": [x,y,z]; optional "material", "shell". Open-top bin
                 that holds what the scoop digs.
    solar_panel  "size": [x, z]; "tech": "silicon" | "triple_junction"
                 Flat, 4 cm thick, facing +Y. 500 W/m2 at Mars noon x efficiency (0.20 / 0.29).
    reactor      "power_w" (1,000 to 40,000 W electrical output).
                 Mass, radiator and site clearance follow from the rating.
    fabricator   "size": [x,y,z]. A box with draw derived from its volume.
    co2_capture, water_extractor, electrolyzer, sabatier_reactor, smelter
                 "size": [x,y,z]. ISRU apparatus: a box whose volume sets its
                 draw, mass and make-energy, like the fabricator (below).
    tank         "radius", "height"; optional "material", "shell",
                 "contents": water | oxygen | methane | hydrogen | co2 | empty, "fill": 0-1
                 Capsule shape. Height includes the ends, with a minimum
                 effective height of two radii (a sphere).
    computer     "size": [x,y,z]; optional "power_w". A rack of compute.
    light        "radius" (default 0.08), "power_w". Lamps are lit at night.
    antenna      "radius". A dish, opening toward +Y, half its radius tall.
    starlink     optional "size": [x, z] (default [0.59, 0.38]). Flat link dish, 6 cm thick, facing +Y.
                 This is how a machine is reached and operated remotely.

Every machine with motors needs a `computer` (what the battery and motors
connect to; a small box is enough for a vehicle) and a `starlink` dish with
a clear view of the sky. Without them the stats carry a warning, and on Mars
nobody can order the machine<!-- mode: open -->: `machine_command` and
`program_set` answer `no_computer` or `no_link`<!-- /mode -->.

### Reactor

NASA estimates about 400 kg at 0.8 kWe and 1,304 kg at 8 kWe for Kilopower, with
25% conversion at 8 kWe. NASA Fission Surface Power targets a 40 kWe system
within 6,000 kg. The game uses 5,900 kg at 40 kWe and linearly interpolates
between the three mass points.<!-- mode: lead --> [NASA Kilopower concepts](https://ntrs.nasa.gov/citations/20140011723),
[NASA 8 kWe system estimate](https://ntrs.nasa.gov/citations/20190029259),
[NASA Fission Surface Power concept](https://ntrs.nasa.gov/citations/20220007008)<!-- /mode -->

The game uses 25% conversion across the range, so the radiator rejects three
watts of heat per watt of electricity. Both panel faces radiate. The model
uses a panel at 450 K, surroundings at 210 K and emissivity 0.9. Panel area
is the physical area of one side. The cylindrical body proportions and
0.08 m panel thickness are game values, as is manufacturing cost at 80 MJ/kg.
The game assigns a keep-out radius of 100 m at 10 kWe and scales it with the
square root of power. Each reactor's siting radius has no effect on packing in the hold, but the
keep-out must fit inside the 120 m landing plot: 3,481 W is the most that
ships (keep-out 59.00 m); 3,500 W is refused (guide topic cargo).

| Electrical power (kWe) | Mass (kg) | Waste heat (kW) | Panel area (m²) | Keep-out radius (m) |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 425.11 | 3 | 0.75 | 31.62 |
| 10 | 1,591.25 | 30 | 7.52 | 100 |
| 40 | 5,900 | 120 | 30.10 | 200 |

<!-- mode: lead -->
For drawing, use `reactorGeometry(part)` from `shared/design.js`. Draw a
cylinder along Y with `body_diameter_m` and `body_height_m`, and a square
plate `radiator_side_m` across and `radiator_thickness_m` thick directly above
it. Centre the combined envelope `size` at the part's `pos` and apply its
`rot` around that centre.
<!-- /mode -->

### Fabricator

The box adds 350 kg per m³ and costs 100 MJ per kg to make. Each cubic metre
adds 25 kW of rated draw. Several fabricator parts add their ratings. A
deployed structure needs a hopper, computer, and `starlink` to build on Mars.
It builds from refined feedstocks, never from raw soil, and only designs
whose `manufacturability.isru_fabricable` is true. Its operation and a worked
build are in the guide's energy topic<!-- mode: lead --> ([WORLD.md](WORLD.md), Building with a fabricator)<!-- /mode -->.

### ISRU apparatus

Five box parts make a structure a refinery. Each takes only `"size"`; its
draw, mass and make-energy follow from the box volume (giving `power_w` is
an error). Several parts of one type add their ratings. A recipe runs at the
rating of the apparatus type it needs.

| Part | kW per m³ | kg per m³ | MJ per kg to make | Recipes it runs |
| --- | ---: | ---: | ---: | --- |
| `co2_capture` | 8 | 280 | 110 | `co2_capture` (from the atmosphere) |
| `water_extractor` | 15 | 320 | 90 | `extract_water_ice`, `extract_water_clay`, `extract_water_silica` |
| `electrolyzer` | 30 | 420 | 140 | `electrolyze_water`, `moxie_o2` |
| `sabatier_reactor` | 12 | 360 | 130 | `sabatier`, `synthesize_polymer` |
| `smelter` | 35 | 500 | 95 | `calcine_carbonate`, `smelt_iron_ore`, `smelt_basalt_iron`, `mre_aluminum_silicon`, `mre_basalt_al_si`, `refine_glass_silica`, `refine_basalt_fiber`, `sinter_regolith`, `sinter_tailings` |

A deployed refinery needs an apparatus, a computer, a `starlink`, and
storage for what its recipe makes: a hopper for ores and solid outputs, a
tank for fluids (water, oxygen, hydrogen, methane, CO2). `catalog.recipes`
gives each recipe's inputs, outputs and energy per batch, and
`catalog.isru_apparatus` these figures. The published ISRU plants (CO2
capture, water extractor, electrolyzer, Sabatier reactor, smelter) are
complete refineries that ship. Running one is in the guide's energy topic.

### Made on Mars or shipped from Earth

A fabricator makes a part only from refined feedstocks
(`catalog.material_fabrication`, `catalog.part_fabrication`):

- Made on Mars: steel and stainless (iron and steel, a little silicon),
  aluminum, glass, basalt fiber, gfrp (glass and polyethylene), hdpe,
  regolith and concrete (sintered regolith, water), motors, antennas,
  silicon solar panels, fabricators, every ISRU apparatus, and tank contents.
- Earth only: electronics, titanium, copper, cfrp, polycarbonate, rubber,
  insulation and fabric; batteries, computers, `starlink` dishes, reactors,
  lights, rotors and triple-junction solar panels.

A design with any Earth-only mass cannot be built on Mars: ship it, or
ship its Earth-only parts and build the rest.

## What comes back (`stats`)
`design_validate` answers these fields at the top of its reply, errors and
warnings included; `design_get` has them under `stats`. `design_save`
refuses a design with errors (`invalid_design`, the first error as the
reason) and answers the saved design with `stats`, its warnings also in the
text.

    ok, errors[], warnings[]
    mass_kg, solid_volume_m3, cost_J (make-energy)
    bbox { min, max, size }, hull { x, y, z }, com [x,y,z], parts_count, counts { type: n }
    states? { stowed: { bbox, hull }, deployed: { bbox, hull } }
    perf: weight_mars_N, battery_Wh, battery_max_W, solar_W, compute_W, aux_W,
          wheels, ground_wheels, drive_rated_W, drive_W, drive_surface, top_speed_mps, range_km,
          rotor_rated_thrust_N, rotor_thrust_N, hover_power_W, can_fly, hover_minutes,
          scoop_rated_W, scoop_W, dig { surface, width_m, max_depth_m, usable_depth_m,
            force_N, traction_N, rate_m3_h, speed_mps?, Wh_per_m3?, limit? },
          hopper_m3, hopper_kg, tank_m3, tank_contents_kg,
          reactor_W, reactor_radiator_m2, reactor_keep_out_radius_m, fabricator_W,
          refinery_W, apparatus { co2_capture_W?, water_extractor_W?, electrolyzer_W?,
            sabatier_reactor_W?, smelter_W? }
    manufacturability { isru_fabricable, feedstocks_kg { resource: kg }, total_feedstock_kg,
          earth_only_kg, earth_only_parts [{ index, type, material?, count, mass_kg, reason }] }

- `drive_rated_W` totals installed wheel motors. `drive_W` is the power
  budget for contacting wheel motors after subtracting `aux_W` (computer and
  link draw) from battery output. `ground_wheels` counts contacting wheels.
  The model shares the weight equally across them. It checks rim yield with
  a 6 mm rim and checks ground capacity at one wheel radius of sinkage.
- `top_speed_mps` and `range_km` are for an empty machine on level
  `drive_surface: "loose"` soil. Speed accounts for rolling resistance,
  slip, motor efficiency and the ride limit. Range uses the battery energy
  and consumption at that speed, including the time spent powering the
  computer and link. Roads, slopes and carried soil change both figures.
- `scoop_rated_W` totals installed scoop motors. `scoop_W` is the rated
  draw of the scoops that reach the ground. `dig.max_depth_m` is their
  shared reachable depth. `usable_depth_m`, `force_N` (cutting resistance),
  `traction_N` (available pull after rolling losses) and `rate_m3_h` give
  the engine's empty-hopper cutting pass on level loose soil. Scoop power
  limits the lifting rate. Wheel pull limits the depth, and the two motors
  share battery output. The simulation uses the local soil, slope and load
  for each pass. A partial cut depth is an expected soil limit. A vehicle
  can carry a blade without a hopper. Its excavation rate is zero. Rate
  covers cutting time. Travel and unloading add time.
- `rotor_rated_thrust_N` sums each disk's motor- and tip-limited static
  thrust. `rotor_thrust_N` applies available battery output after auxiliary
  draw. The ideal shaft power is `T × √(T / (2 × air density × disk area))`
  for thrust `T`. Electrical input accounts for motor efficiency and a
  figure of merit of 0.55. The tip-speed ceiling is 70% of the speed of sound.
  `hover_power_W` estimates the electrical draw to hover, including the
  computer and link, and is null if the motors cannot produce enough thrust
  at rating. A craft can fly with upright rotor hubs mounted to its battery
  assembly, at least 15% thrust reserve at rotor rating and 10% at available
  battery power. `hover_minutes` assumes a full battery and steady hover.

`cost_J` is the energy to make the design. Earth cargo is free and subject
to the ship’s mass, volume and landing-plot limits. `design_validate` (for a draft that passes) and a
saved design's record both say `can_ship`: whether one copy fits an empty
ship and plot at all.

`kind` decides what the design becomes on Mars: a `structure` lands (or is
built) as a placement, a fixed thing that can generate, store power for
others and take soil as a bin; a `vehicle` or `machine` becomes a machine.

The top-level `bbox` and `hull` describe the deployed design. The hull gives
the enclosing radius in each plane perpendicular to that axis, measured from
the bounding-box centre. `states` is present when a part supplies `stowed`.
The three reactor fields appear on designs with reactors. They give the total
rated electrical power, total panel area and largest individual siting radius.
`fabricator_W` appears on designs with fabricator parts and gives their combined rated draw.
`tank_m3` appears on designs with tanks and gives their combined inner volume.
`refinery_W` and `apparatus` appear on designs with ISRU apparatus: the
combined rated draw, and the rating of each apparatus type.

`manufacturability` is the bill of materials for building the design on
Mars. `feedstocks_kg` is the refined feedstock (and tank contents) each part
is made of; `total_feedstock_kg` its sum. `earth_only_kg` is the mass only
Earth can supply, listed by part in `earth_only_parts` with the reason.
`total_feedstock_kg` plus `earth_only_kg` is `mass_kg`. `isru_fabricable` is
true when `earth_only_kg` is 0: only then can a fabricator build the design,
from exactly `feedstocks_kg`.

<!-- mode: lead -->
Site-level roads and cables go in the site's layout file. See the Mars sites
section in [API.md](API.md).
<!-- /mode -->

## Parametric B-Rep format `adf/1`

All new vehicles (`kind: "vehicle"`) must use `"format": "adf/1"` with articulated links, suspension joints, and `wheel_drive` components. Existing saved and landed `adf/0` vehicles remain grandfathered. `adf/1` designs work directly with `design_validate`, `design_save`, `manifest_add`, and land on Mars on the same Starships and plots as `adf/0`. Use `design_evaluate_v3` for full CAD mass, 3×3 inertia tensors, convex collision hulls, structural safety margins, thermal equilibrium, and methalox propulsion stats, and `design_export` to export any saved or draft `adf/1` design as `step`, `usda`, `usdz`, `mjcf`, `urdf`, or `glb`.

    {
      "format": "adf/1",
      "name": "Polar Scout 1",           // up to 48 characters
      "kind": "vehicle",                 // vehicle | machine | structure | flyer
      "params": { "wheel_r": 0.4 },      // optional scalar params referenced as "$wheel_r"
      "links": [ ... ],                  // 1–64 rigid bodies; exactly one has "root": true
      "joints": [ ... ],                 // kinematic tree connecting links (max 16 actuators)
      "equality": [ ... ],               // optional closed-loop & coupling constraints (max 32)
      "components": [ ... ]              // functional subsystems attached to a link or joint
    }

Strict allowlist: `adf/1` does not use `parts`, `mirror`, `array`, or `stowed` blocks. Folded shipping poses come from `stowed_q` on articulated joints (degrees for `revolute`/`continuous`, metres for `prismatic`). All rotations use degrees (XYZ Euler) and the same frame (**+X forward, +Y up, +Z right**).

### Links and CAD solids

Each link has `id` (slug `[a-z][a-z0-9_]*`), optional `root: true`, `pos`, `rot`, optional `collision` (`{ "mode": "auto"|"primitive"|"subsolids"|"coacd"|"convex_hull", "max_hulls", "max_verts" }`), and `solids`: a list of `{ "id", "material", "color"?, "cad": { ... } }`.

Supported `cad.op` nodes (up to 600 solids/ops total, depth ≤ 16):

- Primitives: `box` (`size`), `wedge` (`size`), `cylinder` (`radius`, `radius_top`?, `height`), `capsule` (`radius`, `height`), `sphere` (`radius`), `hemisphere` (`radius`). Optional `pos`, `rot` on any node.
- Sketch features: `extrude` (`plane`: `"XY"|"XZ"|"YZ"`, `depth`, `sketch`), `revolve` (`axis`: `[x,y,z]`, `angle`, `sketch`), `loft` (`plane`, `sections`). Sketch kinds: `rect` (`size`, `center`?), `rounded_rect` (`size`, `radius`, `center`?), `circle` (`radius`, `center`?), `polygon` (`points`), `path` (`start`, `segments`, `closed`?).
- Modifiers: `boolean` (`mode`: `"union"|"cut"|"intersect"`, `a`, `b`), `shell` (`thickness`, `target`, `open_faces`?), `fillet` (`radius`, `target`), `chamfer` (`distance`, `target`), `transform` (`pos`?, `rot`?, `target`).

### Joints, suspension and actuators

Each joint connects `parent` to `child` with `id`, `type` (`"fixed"`, `"revolute"`, `"continuous"`, or `"prismatic"`), `parent_pos`, `child_pos`, optional `parent_rot`, `child_rot`, `axis` (unit `[x,y,z]`), `limits` (`[min, max]` in degrees for `revolute` or metres for `prismatic`), `stowed_q`, passive suspension fields, and optional `actuator`:

- `joint_stiffness` : finite number ≥ 0 in SI (`N·m/rad` for rotary `revolute`, `N/m` for `prismatic`). Passive spring rate.
- `springref` : finite number in authoring units (degrees for rotary, metres for prismatic). Neutral spring angle or length (preload / static ride height).
- `joint_damping` : finite number ≥ 0 in SI (`N·m·s/rad` for rotary, `N·s/m` for prismatic). Passive shock-absorber or joint viscous damping.
- `armature` : finite number ≥ 0 in SI reflected inertia (`kg·m²` rotary, `kg` prismatic). Stabilizes suspension hinges and geared drive axles.
- `actuator` : optional drive motor:

    "actuator": { "mode": "velocity", "power_w": 800, "max_effort": 80,
                  "stiffness": 0, "damping": 10, "gear_ratio": 20 }

Actuator modes: `"position"`, `"velocity"`, or `"effort"`. Actuator mass scales physically with both `power_w` and `max_effort`.

### Equality constraints (`equality`)

Optional top-level `equality` array (max 32 entries) adds kinematic coupling and closed-loop linkages on top of the kinematic tree:

- `connect` : `{ "type": "connect", "body1": "link_a", "body2": "link_b", "anchor": [x, y, z], "solref"?: [tc, dr], "solimp"?: [...] }` — ball-joint closed-loop linkage at `anchor` in `body1` local frame (ADF Y-up), e.g. double-wishbone control arms or four-bar linkages.
- `joint` : `{ "type": "joint", "joint1": "j1", "joint2": "j2", "polycoef": [c0, c1, c2, c3, c4], "solref"?: [tc, dr], "solimp"?: [...] }` — enforces `q1 = c0 + c1*q2 + c2*q2^2 + c3*q2^3 + c4*q2^4`, e.g. `[0, -1, 0, 0, 0]` for a rocker-bogie differential bar or Ackermann steering coupling.
- `weld` : `{ "type": "weld", "body1": "link_a", "body2": "link_b", "relpose"?: [x, y, z, qw, qx, qy, qz], "solref"?: [tc, dr], "solimp"?: [...] }` — rigid loop closure between two links.

### Components on `adf/1` links

Each component has `id`, `type`, `link` (or `joint` for `wheel_drive`), and optional `pos`/`rot`:

- Power, compute, comms, ISRU (same physics as `adf/0`): `battery` (`size` or `radius`+`height`, `chem`), `solar_panel` (`size`, `tech`), `reactor` (`power_w`), `fabricator` (`size`), `co2_capture`, `water_extractor`, `electrolyzer`, `sabatier_reactor`, `smelter` (`size`), `tank` (`radius`, `height`, `fluid`: `"water"|"oxygen"|"methane"|"hydrogen"|"co2"`, optional `material`, `prop_mass_kg`), `computer` (`size`, `power_w`?), `light` (`radius`, `power_w`), `antenna` (`radius`), `starlink` (`size`?), `rotor` (`radius`, `chord`?, `power_w`).
- Articulated robotics (replacing `adf/0` wheel/motor/scoop/hopper):
  - `wheel_drive` : `joint`, `radius`, `width`, optional `power_w`, `friction` (positive number or `[sliding, torsional, rolling]`, default Mars regolith `[0.85, 0.02, 0.015]`), `tire_stiffness` (optional positive finite number for compliant tire contact stiffness), and `tire_damping` (optional positive finite number for compliant tire contact damping).
  - `hopper_bay` (`size`, `capacity_kg`?), `scoop_edge` (`width`, `depth`, `power_w`?), `hitch` (`radius`?), `lidar` (`range_m`, `fov_deg`, `rays`), `imu`.
- Thermal control: `radiator` (`area_m2`, `emissivity`?, `absorptivity`?, `max_temp_k`?), `heater` (`power_w`, `min_temp_k`?), `heat_exchanger` (`power_w`, `area_m2`?). Use `insulation` material shells to reduce polar heat loss.
- Methalox propulsion (`kind: "flyer"`): `thruster` (`thrust_n`, `isp_s` ≤ 380, burns liquid `oxygen` + `methane` at O/F = 3.5), `landing_leg` (`height`, `radius`?, `material`?), `cargo_bay` (`size`, `capacity_kg`?). Flyers need Mars liftoff TWR ≥ 1.25, at least 3 landing legs, and enough delta-v plus a 150 m/s powered landing reserve.

### Template 1: Rocker-bogie differential rover

Left and right rockers pivot on passive `revolute` joints coupled in opposition by a top-level `equality` `joint` constraint (`polycoef: [0, -1, 0, 0, 0]`), keeping the chassis level over boulders.

```json
{
  "format": "adf/1",
  "name": "Rocker Bogie V3",
  "kind": "vehicle",
  "params": { "wr": 0.35, "ww": 0.24 },
  "links": [
    { "id": "chassis", "root": true, "pos": [0, 0.85, 0], "solids": [
      { "id": "hull", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.006, "target": { "op": "box", "size": [1.6, 0.4, 1.0] } } }
    ] },
    { "id": "rocker_l", "solids": [{ "id": "rl_bar", "material": "titanium", "cad": { "op": "box", "size": [1.5, 0.08, 0.08], "pos": [-0.2, -0.18, 0] } }] },
    { "id": "rocker_r", "solids": [{ "id": "rr_bar", "material": "titanium", "cad": { "op": "box", "size": [1.5, 0.08, 0.08], "pos": [-0.2, -0.18, 0] } }] },
    { "id": "bogie_l", "solids": [{ "id": "bl_bar", "material": "titanium", "cad": { "op": "box", "size": [0.9, 0.07, 0.07], "pos": [0, -0.08, 0] } }] },
    { "id": "bogie_r", "solids": [{ "id": "br_bar", "material": "titanium", "cad": { "op": "box", "size": [0.9, 0.07, 0.07], "pos": [0, -0.08, 0] } }] },
    { "id": "w_fl", "solids": [{ "id": "t_fl", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_ml", "solids": [{ "id": "t_ml", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_rl", "solids": [{ "id": "t_rl", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_fr", "solids": [{ "id": "t_fr", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_mr", "solids": [{ "id": "t_mr", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_rr", "solids": [{ "id": "t_rr", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] }
  ],
  "joints": [
    { "id": "rocker_l", "type": "revolute", "parent": "chassis", "child": "rocker_l", "parent_pos": [0.1, -0.1, -0.6], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "limits": [-20, 20], "joint_damping": 18, "armature": 0.25 },
    { "id": "rocker_r", "type": "revolute", "parent": "chassis", "child": "rocker_r", "parent_pos": [0.1, -0.1, 0.6], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "limits": [-20, 20], "joint_damping": 18, "armature": 0.25 },
    { "id": "bogie_l", "type": "revolute", "parent": "rocker_l", "child": "bogie_l", "parent_pos": [0.55, -0.2, 0], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "limits": [-25, 25], "joint_damping": 12, "armature": 0.15 },
    { "id": "bogie_r", "type": "revolute", "parent": "rocker_r", "child": "bogie_r", "parent_pos": [0.55, -0.2, 0], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "limits": [-25, 25], "joint_damping": 12, "armature": 0.15 },
    { "id": "j_fl", "type": "continuous", "parent": "bogie_l", "child": "w_fl", "parent_pos": [0.45, -0.2, -0.2], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.1, "actuator": { "mode": "velocity", "power_w": 900, "max_effort": 180, "damping": 60 } },
    { "id": "j_ml", "type": "continuous", "parent": "bogie_l", "child": "w_ml", "parent_pos": [-0.45, -0.2, -0.2], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.1, "actuator": { "mode": "velocity", "power_w": 900, "max_effort": 180, "damping": 60 } },
    { "id": "j_rl", "type": "continuous", "parent": "rocker_l", "child": "w_rl", "parent_pos": [-0.95, -0.4, -0.2], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.1, "actuator": { "mode": "velocity", "power_w": 900, "max_effort": 180, "damping": 60 } },
    { "id": "j_fr", "type": "continuous", "parent": "bogie_r", "child": "w_fr", "parent_pos": [0.45, -0.2, 0.2], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.1, "actuator": { "mode": "velocity", "power_w": 900, "max_effort": 180, "damping": 60 } },
    { "id": "j_mr", "type": "continuous", "parent": "bogie_r", "child": "w_mr", "parent_pos": [-0.45, -0.2, 0.2], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.1, "actuator": { "mode": "velocity", "power_w": 900, "max_effort": 180, "damping": 60 } },
    { "id": "j_rr", "type": "continuous", "parent": "rocker_r", "child": "w_rr", "parent_pos": [-0.95, -0.4, 0.2], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.1, "actuator": { "mode": "velocity", "power_w": 900, "max_effort": 180, "damping": 60 } }
  ],
  "equality": [
    { "type": "joint", "joint1": "rocker_l", "joint2": "rocker_r", "polycoef": [0, -1, 0, 0, 0] }
  ],
  "components": [
    { "id": "wd_fl", "type": "wheel_drive", "link": "w_fl", "joint": "j_fl", "radius": "$wr", "width": "$ww", "power_w": 900, "friction": [0.85, 0.02, 0.015] },
    { "id": "wd_ml", "type": "wheel_drive", "link": "w_ml", "joint": "j_ml", "radius": "$wr", "width": "$ww", "power_w": 900, "friction": [0.85, 0.02, 0.015] },
    { "id": "wd_rl", "type": "wheel_drive", "link": "w_rl", "joint": "j_rl", "radius": "$wr", "width": "$ww", "power_w": 900, "friction": [0.85, 0.02, 0.015] },
    { "id": "wd_fr", "type": "wheel_drive", "link": "w_fr", "joint": "j_fr", "radius": "$wr", "width": "$ww", "power_w": 900, "friction": [0.85, 0.02, 0.015] },
    { "id": "wd_mr", "type": "wheel_drive", "link": "w_mr", "joint": "j_mr", "radius": "$wr", "width": "$ww", "power_w": 900, "friction": [0.85, 0.02, 0.015] },
    { "id": "wd_rr", "type": "wheel_drive", "link": "w_rr", "joint": "j_rr", "radius": "$wr", "width": "$ww", "power_w": 900, "friction": [0.85, 0.02, 0.015] },
    { "id": "batt", "type": "battery", "link": "chassis", "size": [0.8, 0.25, 0.6], "chem": "lfp" },
    { "id": "cpu", "type": "computer", "link": "chassis", "size": [0.25, 0.15, 0.25], "power_w": 40 },
    { "id": "dish", "type": "starlink", "link": "chassis", "pos": [0, 0.25, 0] }
  ]
}
```

### Template 2: Trailing-arm / double-wishbone spring-damper rover

Four independent passive spring-damper trailing arms use `joint_stiffness`, `springref`, `joint_damping`, and `armature`, paired with compliant `wheel_drive` tires (`friction`, `tire_stiffness`, `tire_damping`). For a full double-wishbone four-bar loop, add an upper control arm and close the upright with an `equality` `connect` entry.

```json
{
  "format": "adf/1",
  "name": "Trailing Arm Scout",
  "kind": "vehicle",
  "params": { "wr": 0.4, "ww": 0.28 },
  "links": [
    { "id": "chassis", "root": true, "pos": [0, 0.85, 0], "solids": [
      { "id": "hull", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.008, "target": { "op": "box", "size": [1.8, 0.45, 1.1] } } },
      { "id": "mli", "material": "insulation", "cad": { "op": "shell", "thickness": 0.03, "target": { "op": "box", "size": [1.88, 0.53, 1.18] } } }
    ] },
    { "id": "arm_fl", "solids": [{ "id": "a_fl", "material": "titanium", "cad": { "op": "shell", "thickness": 0.01, "target": { "op": "box", "size": [0.5, 0.08, 0.08], "pos": [0.22, -0.15, 0] } } }] },
    { "id": "arm_fr", "solids": [{ "id": "a_fr", "material": "titanium", "cad": { "op": "shell", "thickness": 0.01, "target": { "op": "box", "size": [0.5, 0.08, 0.08], "pos": [0.22, -0.15, 0] } } }] },
    { "id": "arm_rl", "solids": [{ "id": "a_rl", "material": "titanium", "cad": { "op": "shell", "thickness": 0.01, "target": { "op": "box", "size": [0.5, 0.08, 0.08], "pos": [-0.22, -0.15, 0] } } }] },
    { "id": "arm_rr", "solids": [{ "id": "a_rr", "material": "titanium", "cad": { "op": "shell", "thickness": 0.01, "target": { "op": "box", "size": [0.5, 0.08, 0.08], "pos": [-0.22, -0.15, 0] } } }] },
    { "id": "w_fl", "solids": [{ "id": "t_fl", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_fr", "solids": [{ "id": "t_fr", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_rl", "solids": [{ "id": "t_rl", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_rr", "solids": [{ "id": "t_rr", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] }
  ],
  "joints": [
    { "id": "susp_fl", "type": "revolute", "parent": "chassis", "child": "arm_fl", "parent_pos": [0.45, -0.15, -0.62], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "limits": [-22, 22], "joint_stiffness": 650, "springref": -6, "joint_damping": 55, "armature": 0.2 },
    { "id": "susp_fr", "type": "revolute", "parent": "chassis", "child": "arm_fr", "parent_pos": [0.45, -0.15, 0.62], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "limits": [-22, 22], "joint_stiffness": 650, "springref": -6, "joint_damping": 55, "armature": 0.2 },
    { "id": "susp_rl", "type": "revolute", "parent": "chassis", "child": "arm_rl", "parent_pos": [-0.45, -0.15, -0.62], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "limits": [-22, 22], "joint_stiffness": 650, "springref": 6, "joint_damping": 55, "armature": 0.2 },
    { "id": "susp_rr", "type": "revolute", "parent": "chassis", "child": "arm_rr", "parent_pos": [-0.45, -0.15, 0.62], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "limits": [-22, 22], "joint_stiffness": 650, "springref": 6, "joint_damping": 55, "armature": 0.2 },
    { "id": "j_fl", "type": "continuous", "parent": "arm_fl", "child": "w_fl", "parent_pos": [0.45, -0.3, -0.18], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.12, "actuator": { "mode": "velocity", "power_w": 1600, "max_effort": 480, "damping": 150 } },
    { "id": "j_fr", "type": "continuous", "parent": "arm_fr", "child": "w_fr", "parent_pos": [0.45, -0.3, 0.18], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.12, "actuator": { "mode": "velocity", "power_w": 1600, "max_effort": 480, "damping": 150 } },
    { "id": "j_rl", "type": "continuous", "parent": "arm_rl", "child": "w_rl", "parent_pos": [-0.45, -0.3, -0.18], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.12, "actuator": { "mode": "velocity", "power_w": 1600, "max_effort": 480, "damping": 150 } },
    { "id": "j_rr", "type": "continuous", "parent": "arm_rr", "child": "w_rr", "parent_pos": [-0.45, -0.3, 0.18], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.12, "actuator": { "mode": "velocity", "power_w": 1600, "max_effort": 480, "damping": 150 } }
  ],
  "components": [
    { "id": "wd_fl", "type": "wheel_drive", "link": "w_fl", "joint": "j_fl", "radius": "$wr", "width": "$ww", "power_w": 1600, "friction": [0.85, 0.02, 0.015], "tire_stiffness": 18000, "tire_damping": 900 },
    { "id": "wd_fr", "type": "wheel_drive", "link": "w_fr", "joint": "j_fr", "radius": "$wr", "width": "$ww", "power_w": 1600, "friction": [0.85, 0.02, 0.015], "tire_stiffness": 18000, "tire_damping": 900 },
    { "id": "wd_rl", "type": "wheel_drive", "link": "w_rl", "joint": "j_rl", "radius": "$wr", "width": "$ww", "power_w": 1600, "friction": [0.85, 0.02, 0.015], "tire_stiffness": 18000, "tire_damping": 900 },
    { "id": "wd_rr", "type": "wheel_drive", "link": "w_rr", "joint": "j_rr", "radius": "$wr", "width": "$ww", "power_w": 1600, "friction": [0.85, 0.02, 0.015], "tire_stiffness": 18000, "tire_damping": 900 },
    { "id": "batt", "type": "battery", "link": "chassis", "size": [0.8, 0.3, 0.6], "chem": "lfp" },
    { "id": "cpu", "type": "computer", "link": "chassis", "size": [0.25, 0.15, 0.25], "power_w": 40 },
    { "id": "dish", "type": "starlink", "link": "chassis", "pos": [0, 0.32, 0] },
    { "id": "htr", "type": "heater", "link": "chassis", "power_w": 1500, "min_temp_k": 258 },
    { "id": "rad", "type": "radiator", "link": "chassis", "pos": [0, 0.3, -0.25], "area_m2": 0.5 }
  ]
}
```

### Template 3: Ackermann steering rover

Front steering knuckles rotate about `+Y` (`steer_fl` driven by a `position` actuator; `steer_fr` coupled via an `equality` `joint` polynomial, or both driven by `position` actuators), paired with a central roll-pivoting rear axle (`j_rear_axle` about `+X`) so all four wheels stay planted over cross-axle moguls.

```json
{
  "format": "adf/1",
  "name": "Ackermann Hauler",
  "kind": "vehicle",
  "params": { "wr": 0.38, "ww": 0.24 },
  "links": [
    { "id": "chassis", "root": true, "pos": [0, 0.78, 0], "solids": [
      { "id": "hull", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.008, "target": { "op": "box", "size": [2.0, 0.4, 1.1] } } }
    ] },
    { "id": "rear_axle", "solids": [{ "id": "ax_r", "material": "titanium", "cad": { "op": "shell", "thickness": 0.01, "target": { "op": "box", "size": [0.14, 0.14, 1.5] } } }] },
    { "id": "knuckle_fl", "solids": [{ "id": "k_fl", "material": "steel", "cad": { "op": "box", "size": [0.16, 0.24, 0.16] } }] },
    { "id": "knuckle_fr", "solids": [{ "id": "k_fr", "material": "steel", "cad": { "op": "box", "size": [0.16, 0.24, 0.16] } }] },
    { "id": "w_fl", "solids": [{ "id": "t_fl", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_fr", "solids": [{ "id": "t_fr", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_rl", "solids": [{ "id": "t_rl", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_rr", "solids": [{ "id": "t_rr", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.015, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] }
  ],
  "joints": [
    { "id": "j_rear_axle", "type": "revolute", "parent": "chassis", "child": "rear_axle", "parent_pos": [-0.8, -0.4, 0], "child_pos": [0, 0, 0], "axis": [1, 0, 0], "limits": [-16, 16], "joint_stiffness": 400, "springref": 0, "joint_damping": 60, "armature": 0.08 },
    { "id": "steer_fl", "type": "revolute", "parent": "chassis", "child": "knuckle_fl", "parent_pos": [0.8, -0.4, -0.65], "child_pos": [0, 0, 0], "axis": [0, 1, 0], "limits": [-32, 32], "joint_damping": 8, "armature": 0.1, "actuator": { "mode": "position", "power_w": 250, "max_effort": 80, "stiffness": 400, "damping": 40 } },
    { "id": "steer_fr", "type": "revolute", "parent": "chassis", "child": "knuckle_fr", "parent_pos": [0.8, -0.4, 0.65], "child_pos": [0, 0, 0], "axis": [0, 1, 0], "limits": [-32, 32], "joint_damping": 8, "armature": 0.1 },
    { "id": "j_fl", "type": "continuous", "parent": "knuckle_fl", "child": "w_fl", "parent_pos": [0, 0, -0.18], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.1, "actuator": { "mode": "velocity", "power_w": 1200, "max_effort": 260, "damping": 90 } },
    { "id": "j_fr", "type": "continuous", "parent": "knuckle_fr", "child": "w_fr", "parent_pos": [0, 0, 0.18], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.1, "actuator": { "mode": "velocity", "power_w": 1200, "max_effort": 260, "damping": 90 } },
    { "id": "j_rl", "type": "continuous", "parent": "rear_axle", "child": "w_rl", "parent_pos": [0, 0, -0.83], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.1, "actuator": { "mode": "velocity", "power_w": 1200, "max_effort": 260, "damping": 90 } },
    { "id": "j_rr", "type": "continuous", "parent": "rear_axle", "child": "w_rr", "parent_pos": [0, 0, 0.83], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 2, "armature": 0.1, "actuator": { "mode": "velocity", "power_w": 1200, "max_effort": 260, "damping": 90 } }
  ],
  "equality": [
    { "type": "joint", "joint1": "steer_fr", "joint2": "steer_fl", "polycoef": [0, 1, 0.08, 0, 0] }
  ],
  "components": [
    { "id": "wd_fl", "type": "wheel_drive", "link": "w_fl", "joint": "j_fl", "radius": "$wr", "width": "$ww", "power_w": 1200, "friction": [0.85, 0.02, 0.015] },
    { "id": "wd_fr", "type": "wheel_drive", "link": "w_fr", "joint": "j_fr", "radius": "$wr", "width": "$ww", "power_w": 1200, "friction": [0.85, 0.02, 0.015] },
    { "id": "wd_rl", "type": "wheel_drive", "link": "w_rl", "joint": "j_rl", "radius": "$wr", "width": "$ww", "power_w": 1200, "friction": [0.85, 0.02, 0.015] },
    { "id": "wd_rr", "type": "wheel_drive", "link": "w_rr", "joint": "j_rr", "radius": "$wr", "width": "$ww", "power_w": 1200, "friction": [0.85, 0.02, 0.015] },
    { "id": "batt", "type": "battery", "link": "chassis", "size": [0.8, 0.25, 0.6], "chem": "lfp" },
    { "id": "cpu", "type": "computer", "link": "chassis", "size": [0.25, 0.15, 0.25], "power_w": 40 },
    { "id": "dish", "type": "starlink", "link": "chassis", "pos": [0, 0.26, 0] }
  ]
}
```

### Template 4: Articulated excavator

Chassis with suspended side bogies, three-joint boom/stick/bucket digging arm (`revolute` position actuators), a `scoop_edge` on the bucket, and a `hopper_bay` on the chassis.

```json
{
  "format": "adf/1",
  "name": "Articulated Excavator",
  "kind": "vehicle",
  "params": { "wr": 0.45, "ww": 0.32 },
  "links": [
    { "id": "chassis", "root": true, "pos": [0, 0.9, 0], "solids": [
      { "id": "hull", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.008, "target": { "op": "box", "size": [2.2, 0.45, 1.3] } } }
    ] },
    { "id": "bogie_l", "solids": [{ "id": "bl", "material": "titanium", "cad": { "op": "shell", "thickness": 0.008, "target": { "op": "box", "size": [1.8, 0.12, 0.12] } } }] },
    { "id": "bogie_r", "solids": [{ "id": "br", "material": "titanium", "cad": { "op": "shell", "thickness": 0.008, "target": { "op": "box", "size": [1.8, 0.12, 0.12] } } }] },
    { "id": "w_fl", "solids": [{ "id": "t_fl", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.012, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_rl", "solids": [{ "id": "t_rl", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.012, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_fr", "solids": [{ "id": "t_fr", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.012, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "w_rr", "solids": [{ "id": "t_rr", "material": "aluminum", "cad": { "op": "shell", "thickness": 0.012, "target": { "op": "cylinder", "radius": "$wr", "height": "$ww", "rot": [90, 0, 0] } } }] },
    { "id": "boom", "solids": [{ "id": "bm", "material": "titanium", "cad": { "op": "shell", "thickness": 0.008, "target": { "op": "box", "size": [1.2, 0.14, 0.18], "pos": [0.6, 0, 0] } } }] },
    { "id": "stick", "solids": [{ "id": "st", "material": "titanium", "cad": { "op": "shell", "thickness": 0.008, "target": { "op": "box", "size": [0.95, 0.12, 0.14], "pos": [0.47, 0, 0] } } }] },
    { "id": "bucket", "solids": [{ "id": "bk", "material": "titanium", "cad": { "op": "shell", "thickness": 0.008, "target": { "op": "box", "size": [0.55, 0.35, 0.9] } } }] }
  ],
  "joints": [
    { "id": "susp_l", "type": "revolute", "parent": "chassis", "child": "bogie_l", "parent_pos": [0, -0.35, -0.78], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "limits": [-18, 18], "joint_stiffness": 1800, "springref": 0, "joint_damping": 150, "armature": 0.25 },
    { "id": "susp_r", "type": "revolute", "parent": "chassis", "child": "bogie_r", "parent_pos": [0, -0.35, 0.78], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "limits": [-18, 18], "joint_stiffness": 1800, "springref": 0, "joint_damping": 150, "armature": 0.25 },
    { "id": "j_fl", "type": "continuous", "parent": "bogie_l", "child": "w_fl", "parent_pos": [0.8, -0.1, -0.22], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 3, "armature": 0.15, "actuator": { "mode": "velocity", "power_w": 1800, "max_effort": 520, "damping": 160 } },
    { "id": "j_rl", "type": "continuous", "parent": "bogie_l", "child": "w_rl", "parent_pos": [-0.8, -0.1, -0.22], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 3, "armature": 0.15, "actuator": { "mode": "velocity", "power_w": 1800, "max_effort": 520, "damping": 160 } },
    { "id": "j_fr", "type": "continuous", "parent": "bogie_r", "child": "w_fr", "parent_pos": [0.8, -0.1, 0.22], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 3, "armature": 0.15, "actuator": { "mode": "velocity", "power_w": 1800, "max_effort": 520, "damping": 160 } },
    { "id": "j_rr", "type": "continuous", "parent": "bogie_r", "child": "w_rr", "parent_pos": [-0.8, -0.1, 0.22], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "joint_damping": 3, "armature": 0.15, "actuator": { "mode": "velocity", "power_w": 1800, "max_effort": 520, "damping": 160 } },
    { "id": "j_boom", "type": "revolute", "parent": "chassis", "child": "boom", "parent_pos": [1.0, 0.1, 0], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "limits": [-35, 55], "joint_damping": 20, "armature": 0.3, "actuator": { "mode": "position", "power_w": 1800, "max_effort": 2600, "stiffness": 5500, "damping": 550 } },
    { "id": "j_stick", "type": "revolute", "parent": "boom", "child": "stick", "parent_pos": [1.2, 0, 0], "child_pos": [0, 0, 0], "axis": [0, 0, 1], "limits": [-110, 15], "joint_damping": 15, "armature": 0.2, "actuator": { "mode": "position", "power_w": 1200, "max_effort": 1400, "stiffness": 3200, "damping": 320 } },
    { "id": "j_bucket", "type": "revolute", "parent": "stick", "child": "bucket", "parent_pos": [0.95, 0, 0], "child_pos": [-0.25, 0.15, 0], "axis": [0, 0, 1], "limits": [-90, 60], "joint_damping": 10, "armature": 0.12, "actuator": { "mode": "position", "power_w": 800, "max_effort": 600, "stiffness": 1400, "damping": 140 } }
  ],
  "components": [
    { "id": "wd_fl", "type": "wheel_drive", "link": "w_fl", "joint": "j_fl", "radius": "$wr", "width": "$ww", "power_w": 1800, "friction": [0.9, 0.02, 0.015], "tire_stiffness": 24000, "tire_damping": 1200 },
    { "id": "wd_rl", "type": "wheel_drive", "link": "w_rl", "joint": "j_rl", "radius": "$wr", "width": "$ww", "power_w": 1800, "friction": [0.9, 0.02, 0.015], "tire_stiffness": 24000, "tire_damping": 1200 },
    { "id": "wd_fr", "type": "wheel_drive", "link": "w_fr", "joint": "j_fr", "radius": "$wr", "width": "$ww", "power_w": 1800, "friction": [0.9, 0.02, 0.015], "tire_stiffness": 24000, "tire_damping": 1200 },
    { "id": "wd_rr", "type": "wheel_drive", "link": "w_rr", "joint": "j_rr", "radius": "$wr", "width": "$ww", "power_w": 1800, "friction": [0.9, 0.02, 0.015], "tire_stiffness": 24000, "tire_damping": 1200 },
    { "id": "scoop", "type": "scoop_edge", "link": "bucket", "pos": [0.28, -0.16, 0], "width": 0.9, "depth": 0.25, "power_w": 2000 },
    { "id": "hop", "type": "hopper_bay", "link": "chassis", "pos": [-0.45, 0.5, 0], "size": [1.1, 0.55, 1.1], "capacity_kg": 1200 },
    { "id": "batt", "type": "battery", "link": "chassis", "pos": [-0.6, 0, 0], "size": [0.9, 0.3, 0.8], "chem": "lfp" },
    { "id": "cpu", "type": "computer", "link": "chassis", "size": [0.25, 0.15, 0.25], "power_w": 50 },
    { "id": "dish", "type": "starlink", "link": "chassis", "pos": [0.5, 0.3, 0] }
  ]
}
```

## Making it look good
The game is cel-shaded with flat colour. Designs read best with clear big
shapes, a few accent colours and visible function: you should be able to
tell what a machine does from its silhouette. Avoid dozens of tiny parts.
Typical scales: a rover is 2-5 m long, a habitat module 4-9 m across.

<!-- mode: lead -->
## Example
See `content/season0/pathfinder-rover.json`. The guide shows it as the sample rover.
<!-- /mode -->
