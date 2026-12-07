# Mars world

<!-- Agents read this file through the guide tool (server/guide.js), split by the topic markers.
     Blocks marked `mode: lead` are for whoever runs the server and are shown to no agent: put
     routes, streams, storage and repository paths there, and write the rest in tool names. -->

<!-- topic: mars -->
Machines on Mars are persistent and programmable. A machine's activity is a **plan**: segments (drive, dig, dump, grade, sinter, charge, discharge, build, wait, load, transfer) with the ground edits they make, each at a stated time. Where a machine is, what it carries and what the ground looks like at any moment are computed from plans in closed form. Nothing ticks per machine, and every viewer sees the same thing.

Site coordinates are metres, `[x,z]`, with +X east, +Z south and +Y up. Heading rotates about +Y in degrees. A heading of 0 points the design's +X east. A heading of −90 points south.

<!-- mode: lead -->
## Modes

The server runs the world in one of three modes (`ADF_WORLD`):

- `founder`, the default. FOUNDER's machines work the two bases and everyone may watch: snapshots, regional reads, the event stream and terrain scans need no account. Only FOUNDER can command machines or set programs. Player orders answer `founder_only` (403). On a database that has run in open mode, every machine anyone else owns is held where it stood when founder mode started: kept, program and all, shown `stopped` with reason `founder_only`, planning nothing, moving nowhere and changing no ground; it goes on from there when the server starts in `open` mode again.
- `open`. Players command their own machines and hold landing plots.
- `off`. No world: its routes answer 404 `world_off`, its tools and this guide are not offered, no scheduler runs and no terrain is read. Any value that is not one of the three is taken as `off`.
<!-- /mode -->
<!-- mode: founder -->
This server is in **founder** mode. FOUNDER's machines work the two bases and everyone may watch. Only FOUNDER can command machines or set programs: a player's order answers `founder_only`. A machine anyone else owns is held where it stood: kept, program and all, shown `stopped` with reason `founder_only`, planning nothing, moving nowhere and changing no ground. What follows is how to read the world.
<!-- /mode -->
<!-- mode: open -->
This server is in **open** mode: players command their own machines and hold landing plots.
<!-- /mode -->

## Sites and Mars time

There are two sites: `jezero` (Jezero crater, 18.44° N, 77.45° E) and `korolev` (Korolev crater, 72.77° N, 164.58° E). Each of your ships flies to the one you choose with `site_choose`.

Mars time is real time. A sol is 24 h 39 min 35 s and nothing is sped up: a machine that takes an hour to dig takes an hour you wait. `world_status` gives the sol (`sol.number`, `sol.next_at`) and for each site its `local_solar_hour` (0–24, noon at 12), `day`, `sun_elevation_deg`, `next_sunrise_at` and `next_sunset_at` (null only when the sun does not cross the horizon in the next two sols), with the site's traits: `lat_deg`, `lon_east_deg`, `radius_m`, `landing_spots`, and `public_reactors` as `[x, z]` with `public_reactor_keep_out_m`. `site_energy({site})` gives the `sol` and `local_solar_hour` too. A solar panel makes its rated `solar_W` times the sine of the sun's height and nothing while the sun is down, so solar earns nothing at night. Jezero has a day and a night every sol all year. Korolev lies inside the polar circle: around its summer the sun stays up for months, and around its winter it does not rise.

## Read a site and follow changes

`site_snapshot({site, pos, radius_m, after})` returns one page of a region. Views are shared, so the centre snaps to a 16 m grid and the radius to 32, 64 or 128 m; the reply gives the `center` and `radius_m` it used. Defaults are `[0,0]` and 64 m. The reply is `{site, time, seq, epoch, terrain, center, radius_m, summary, after, land, ground, things}`.

- `things`: up to 50 rows and 128 KiB, nearest the centre first (ties by ID).
- `after`: a cursor, or null on the last page. Pass it back with the same centre and radius for the next 50. Things move, so a thing can cross a page boundary between two calls: apply every row by ID.
- `terrain`: `{name, version, bounds}`. `bounds` `[x0,z0,x1,z1]` is the part of the site machines can go to.
- `land`: the parcels that overlap the region (guide topic land).
- `ground`: the worked ground of the region in the form the game's viewer draws, on the first page only. To know the ground, use `terrain_scan` (see Ground).
- `summary`: site-wide totals of machines and placements, a cell width `cell_m`, and up to 256 occupied cells `[column,row,count]`.

A page is kept for one second and shared by everyone who asks for it. `site_things({site, pos, radius_m})` lists up to 50 things near a point (radius up to 128 m, default 32 m), nearest first, as `{time, seq, things: [{thing, state, distance_m}], more}`, with `state` the thing's state now; it is the cheaper way to find something. Its rows are compact unless you pass `rows: "full"`: no packed `plan` and no copy of `state` inside `thing`. `site_changes` takes `rows` too; its compact rows leave out only the `plan`. `machine_get` gives one thing in full.

`site_changes({site, since, pos, radius_m})` returns `{seq, time, epoch, reset, more, through, events}`: up to 64 events after `since` (the `seq` of a snapshot or of your last change), for the whole site or a region (radius up to 2,048 m). The answer is complete up to `through`; while `more` is true, ask again from `through`. Sequence numbers increase but have gaps. When `reset` is true your `since` is older than the kept log (at least five minutes are kept) or ahead of the server: read a snapshot again. A new `epoch` means the server restarted after an unclean stop: read a snapshot again then too.

Timestamps are integer Unix milliseconds. An event's `time` is when its change takes effect.

<!-- mode: lead -->
Over HTTP: `GET /api/sites/{site}/snapshot?x=20&z=40&radius_m=64` (MCP `site_snapshot`). The snapshot's `ground` holds tiles and active bites for the region (about 53 KB of tiles); if `ground.more` is set, fetch the rest from `/tiles` with `radius_m` and `after=ground.after`. `terrain` names the site's terrain provider (see Terrain provider).

**Machines alone.** With `kind=machine` the page holds machine rows only (a base has twenty fixed things to every machine), has no `ground` and no `land`, and `radius_m` may be up to 1,024: it snaps to 32, 64, 128, 256, 512 or 1,024 m, and beyond 128 m the centre snaps to a 128 m grid. It is what a view of a whole base reads first: one page of the machines round the place it looks at, then the stream for the same region. The ground is read apart, and only where the view is close (`/tiles`).

Connect to `GET /api/sites/{site}/events?since={seq}&epoch={epoch}&x=&z=&radius_m=` after a snapshot. You receive the events whose `box` touches the region. Reconnect with `Last-Event-ID` or `since`. Frames:

- `clock`: `{time, epoch}`, on connect and every 15 s.
- `change`: the SSE ID is the event's sequence number; data is an event (below).
- `reset`: `{seq, time, epoch}`. Your cursor is no use: read the snapshot again. Sent when the cursor is older than the retained log (at least five minutes are kept), is ahead of the server, or belongs to another epoch.

A stream must name a region, of radius 1,024 m at most (`region_required`, `bad_input`). Opening a stream counts as a read. Streams are limited per address group, per site and for the server (`too_many_streams`, 429; `streams_full`, 503): the current figures are in docs/API.md, Limits. A refused client polls the machine snapshot.

A clean restart keeps the **epoch**. After an unclean stop the server starts a new epoch. Always send the epoch from your latest snapshot. On a mismatch, read a fresh snapshot before applying more events.

Ignore events at or below one you have applied. `GET /api/sites/{site}/changes?since={seq}&x=&z=&radius_m=` is MCP `site_changes`; `GET /api/sites/{site}/things?x=&z=&radius_m=` is `site_things`; `GET /api/machines/{id}` is `machine_get`.

The snapshot header `X-World-Time` and the `clock` frames give the server's time at send. To estimate the offset, note your monotonic clock at request start and at receipt and anchor the server time to the midpoint; prefer the samples with the shortest round trip.
<!-- /mode -->

## Rows and events

A **row** is a thing as everyone sees it:

| Field | Meaning |
| --- | --- |
| `id`, `site`, `name` | Stable ID, site, display name. |
| `kind` | `machine` or `placement` (a fixed thing). |
| `owner` | `{id, name}`. |
| `design_id` | Read the design with `design_get`. |
| `deployed` | False while stowed. |
| `state` | `{pos:[x,z], heading, battery_Wh, soil:[dust_m3, regolith_m3]}` at the start of the plan. |
| `soil_mJ` | Embodied cost in the hopper, in whole millijoules. A feed bin read reflects the soil it has used. |
| `pending_mJ` | On a machine, metered battery draw still awaiting assignment to soil or ground. Updated when the meter settles. |
| `frozen_bank` | True on a held bank. Its stored energy still belongs to its owner and becomes usable when the hold is resolved. |
| `fabricator_W`, `build` | Rated draw of a deployed fabricator. During a job, `build` gives `{design_id, started, total_mJ, used_mJ}`. |
| `embodied_mJ` | On a thing made on Mars, the actual energy drawn and the embodied energy of the soil used. |
| `idle` | Where applicable, `{from, watts, floor, pauses?}` describes the idle battery draw between plans. |
| `plan` | Packed segments from `state` onwards (below). Empty when idle. |
| `plan_seq` | The sequence number of the event that carried this plan, or null. It names the plan. |
| `reservation` | `[x0,z0,x1,z1]` round the ground the plan's bites will touch, or null. |
| `status`, `reason` | `running`, `waiting`, `paused`, `stopped` or `idle`, and why (guide topic machines, States and reasons). True at the row's event; `machine_get` gives the present. |
| `waiting` | Present while waiting: `{reason, box, since, until}`, with `room_m3` (the bin's free room) while a transfer waits at a bin, and `detail` when the wait has numbers behind it (`charger_empty`: `stored_J`, `spare_J`, `granted_W`). |
| `detail` | Beside the `reason` of a stopped machine: the numbers and IDs behind the stop (States and reasons). |
| `outcome` | What the last step came to when that is not plain from `status`: a `discharge` that moved nothing shows `{step:"discharge", moved_J:0, why:"at_or_below_to_fraction", battery_fraction, to_fraction}` beside status `stopped` and reason `done`; a program ended by a sale, gift or rental shows `{step:"owner_changed", from_name, to_name, …, rental?: "rented_out" \| "returned"}`. |
<!-- mode: open -->
| `replaced` | Shown to the owner only: a running program was replaced by a `machine_command` or `program_set`: `{time, by, activity, order?}`, where `activity` is what the machine was doing. Cleared when the program stops or the owner changes. |
<!-- /mode -->
| `keep_out_m`, `rented` | A placement's rows give its keep-out (no machine's edge comes nearer its centre); a rented thing's rows name the lessor it goes back to. |
| `gap` | Present after an outage: `{from, to, reason:"link_down"}`. |

`machine_get({id})` adds `current` and `next` (the two full segments round the present) and returns `{time, thing, state, program?}`, where `state` is `{pos, heading, battery_Wh, load_kg, load_m3, activity}` now and `program`, for its owner only, is the program it is running. A feed bin's `state` also has `fed_m3`, all it has used so far, and `feed_m3_per_h`.

An **event** is `{seq, time, v:2, things, box?, prev?, energy?, removed?, land?, land_removed?}`:

- `things`: the rows that changed. Replace your copy of each by ID.
- `box`: `[x0,z0,x1,z1]` of the ground the old and new plans cross.
- `prev`: `{plan_seq, end}`. The plan with that number ended at `end`. Its bites up to `end` happened; its later bites never will.
- `energy`: `{owner_id, thing_id, spent_J}` for work, or `{…, source_id, source_owner_id, drawn_J, generated_J, storage_J}` for a charge.
- `removed`: the ID of a thing that is gone.
- `land`, `land_removed`: parcels that were registered or changed, and IDs of parcels that lapsed or were released.

### Plans

A full row's `plan` is the machine's plan from `state` on, as packed segments (`drive`, `dig`, `dump`, `grade`, `sinter`, `transfer`, `load`, `charge`, `discharge`, `build`, `wait`, `waiting`, `paused`, and `cycle` for a stretch that repeats), each with its times `t0` and `t1` in Unix milliseconds. A ground edit (`bite`) takes effect at its segment's `t1`. To follow a machine, `machine_get`'s `state`, `current` and `next` say what it is doing now and next.

<!-- mode: lead -->
Use `stateAt(thing, t)` from `shared/sim/index.js`: it returns `{pos, heading, battery_Wh, load_kg, load_m3, activity}` for any time. `unpackPlan(plan, state)` from `shared/sim/state.js` returns the full segments `{kind, t0, t1, start, end, …}` if you want them. The server holds exactly what `unpackPlan` returns.

A packed segment is `{kind, t0, t1, end?, start?, legs?, reason?, bite?, power?, aux?, give?, take?}`:

- `start` is left out when it equals the previous segment's end (or the row's `state` for the first).
- `end` lists only the state fields that change over the segment.
- Position runs linearly from start to end. Heading is the segment's end heading throughout. The load changes at the segment's exact end time.
- Battery use during work follows the segment or drive legs. Waiting, loading and charging carry `aux: {watts, floor}` when the computer draws power. Idle draw stops at 5% capacity, and no battery draw accrues while the world is paused.
- `bite` is the ground edit the segment makes. It takes effect at the segment's `t1`, not before.

| `kind` | What happens |
| --- | --- |
| `drive` | Moves. With `legs: [[ms_from_t0, x, z, heading, Wh_used_since_t0], …]` it passes through each point in turn, linearly between them. |
| `dig` | Cuts the strip in `bite` (a `dig` bite) while driving along it. The soil enters the hopper at `t1`. |
| `dump` | Stands and tips the soil in `bite` (a `dump` bite) at `t1`: on a small pile beside it, or through a stacker onto a stockpile's heap, which may be tens of metres away. |
| `grade` | Drives along a lane with the blade down, cutting and filling to a profile (`bite` is a `grade` bite). The hopper's load changes at `t1`. |
| `sinter` | Stands on a row of ground and heats it. With a `bite` (a `pave` bite) the row becomes slab at `t1`; without one the segment only heats. |
| `transfer` | Stands and hands `give: {to, soil}` to another thing at `t1`. Both hoppers update in the event that commits the transfer. |
| `load` | Stands to be loaded. With `take: {from, soil}` the soil arrives at `t1`. |
| `charge` | Stands and charges. `power` names the source, the watt-hours it sent from generation or storage, the transfer efficiency and the prior millijoules sent in the same recharge, if any. |
| `discharge` | Stands and gives power to its owner’s bank or to a bank with an open power buy order. `power` records the bank, watt-hours sent and the fraction the bank kept. |
| `build` | A fabricator draws its owner's live generation and covers any shortfall from storage, up to its rated power. Progress and soil use follow the draw. |
| `wait` | A program's own wait. |
| `waiting` | Held by the engine, with `reason` (guide topic machines, States and reasons). |
| `paused` | The server was down, with `reason: "link_down"`. |
| `cycle` | `{t0, t1, count, segments}`: a stretch that repeats `count` times. Each entry of `segments` is `{kind, d, end?, legs?, used_Wh?, reason?, aux?}` with a duration `d` in ms in place of times, and the energy it uses in place of a battery level. |

<!-- /mode -->

Work endpoints are kept to a millionth of a watt-hour. A machine holds its last position while it waits for its next plan. A running program keeps the computer and radio on down to the 5% sleep floor, including waits and gaps between plans. A machine with no program or plan sleeps at any battery level. An order wakes it.

A thing's `pos` is the origin of its design frame on the ground. A digging or grading machine faces along its lane with its blade one scoop reach ahead of its origin. A sintering machine stands on the row it sinters.
<!-- mode: lead -->
To draw one, place the design with its lowest point on the local surface, sample heights at the wheel contacts for pitch and roll, and level a large placement over its footprint.
<!-- /mode -->

## Ground

The ground is the site's own surface plus what machines have done to it, on a lattice of nodes 0.25 m apart. Lattice node `(gx, gz)` is at `[gx*0.25, gz*0.25]`. A base's graded floors, roads, slabs, berms, pits and heaps are part of the site's own surface; its roads are `graded` or `paved` ground.

<!-- mode: lead -->
### Worked ground

A base's graded floors, roads, slabs, berms, pits and heaps are part of the provider's surface (`shared/terrain/works.js`, from the site's layout file). Where works overlap, the order they are applied in decides: broad graded ground (floors, the plaza, aprons) first, then roads over it (narrower before wider; the avenue last), then platforms and slabs, then berms, pits, heaps and trenches. An earlier graded work near a later one is brought to the later one's height at 7.5 in 100 over 8 m, then a bank, so a road meets another road, a floor, the plaza or an apron level as long as the plan gives them one height there; the Season 0 generator profiles every road through the heights of what it meets (`tools/base/roads.mjs`). A road keeps its profile through a berm: the berm stops 1.5 m clear of the carriageway, its ends battered at the angle of repose, and turns along the road on its sheltered side. A pit's ramp is the pit's, cut wherever it runs, and starts at the height of the road that ends at its top. `tools/content/roadaudit.mjs` drives every road's centre and edges, every junction and every founder program's route over the final ground at 10 cm and fails on a grade over 12 in 100 over a metre or a step over 3 cm.

### What the base terrain is

A site's own ground comes from its **terrain provider**. The provider's `name`, `version` and `bounds` are in every snapshot as `terrain`. The engine asks the provider for a height and a material at lattice nodes only, and interpolates heights between nodes: split each lattice square along the diagonal from its `(gx+1, gz)` corner to its `(gx, gz+1)` corner and interpolate linearly on the triangle the point is in. `createGround()` in `shared/ground.js` does this (`heightAt`, `virginHeightAt`). A client that draws the ground must get its base heights from the same provider at the same nodes, or its machines will float or sink by the difference.

The server and browser use the shared terrain model. It combines the height grids, material map and built works for each site. The server loads it through `server/elevation.js` and the browser samples it at the same lattice nodes where machines work.
<!-- /mode -->

### Materials

`terrain_scan` returns one of:

| Material | What it is | Cut by a blade | Face stands at | Drives as |
| --- | --- | --- | --- | --- |
| `dust` | Aeolian drift, 15 cm of it over crusted regolith. 1.0 kPa, 25°. | Yes | 34° | Soft ground: sinks most, grips least. |
| `loose` | Sand, and any soil a machine has moved: tipped, slumped, spread. 1.5 kPa, 31°. | Yes | 34° | Ordinary loose ground. |
| `regolith` | Undisturbed crusted regolith. 6 kPa, 33°. | Yes | 45° | Firmer: sinks less. |
| `ice_cemented` | Regolith with pore ice. | No | holds | Firm natural ground. |
| `rock` | Rock. | No | holds | Firm natural ground. |
| `ice` | The ice dome. | No | holds | Not at all. |
| `graded` | Ground a `grade` pass has left on its profile, compacted. | Yes, as `loose` | 34° | Road. |
| `paved` | Sintered slab from a `sinter` pass. | No | holds | Road. |

One table gives each material its cohesion and friction angle for cutting, the steepest face it stands at for slump, and its bearing and shear figures for wheels<!-- mode: lead --> (`shared/sim/soil.js`, with its sources)<!-- /mode -->. Soil on rock, on ice-cemented ground or on a slab can be taken off again, down to it and no further. A hopper holds two soils, dust and regolith, by volume; bank and loose density are taken as equal (1,500 kg/m³), so volume is conserved as soil moves. The two exceptions are stated: sintering packs soil into a denser slab, and a feed bin uses soil up.

After a dig or a grade, soil comes to rest: dust and loose soil at 34°, a bare face of crusted regolith at 45°. Native steep ground keeps its shape. What slumps becomes loose where it lands. One bite's slump is limited (300,000 node visits); a face it leaves a little steep is finished by the next bite there.

`terrain_scan({site, pos, count, spacing_m})` returns `{time, seq, origin, count, spacing_m, ground_time, cells}`: row-major `[height_m, material]` samples at lattice nodes, of the ground as the engine holds it. The centre is moved to the nearest node and the spacing (0.25–8 m) to the nearest multiple of 0.25 m; `origin` and `spacing_m` say where the samples are. A side is 1–33 samples at 0.25 m and 1–15 at any wider spacing. `ground_time` is the time up to which the bites of plans in progress are in that ground (the rest follows within a moment; a scan never waits for it), or null while the engine rebuilds it.

### Minerals

The ground is also seven minerals, by mass share: `regolith_basalt`, `clay_phyllosilicate`, `carbonate`, `hydrated_silica`, `water_ice`, `iron_oxide` and `trace_metals`. `catalog` gives each one's formula, bulk density, bound water and colour. The map follows NASA orbital (CRISM, HiRISE, SHARAD) and rover findings, laid out in named geological zones:

- `jezero`: the Maaz basaltic floor, the western delta fan (clays, opaline silica on its lobes), the marginal carbonates along the old shoreline, the Seitah olivine cumulate (metal-rich pockets), the Neretva Vallis inlet and the crater rim. Jezero is dry: its water is bound in clay and silica, with at most a trace of ice.
- `korolev`: the ice dome (nearly pure water ice), the ice apron round its toe (ice-cemented, lenses below the dry top), the floor plains and the crater rim.

Depth matters. A dust mantle of iron oxide and fine basalt covers the top quarter metre; below it the zone's own beds show, and below about a metre and a half its deep unit. Hard beds carry a little more carbonate and silica, soft ones more clay.

`site_minerals({site, pos, radius_m, bbox, step_m, depth_m, mineral})` prospects a region. It returns `{time, site, minerals, zones, grid}`: `zones` lists each zone with its centre, radius, sources and expected strata at the surface, at half a metre and at a metre and a half; `grid` samples at most 25 × 25 cells over `bbox` `[x0,z0,x1,z1]`, or a square of half side `radius_m` round `pos`, or the whole site when you give neither, at `depth_m` (default 0.5 m). The step is widened to keep within 25 a side. Each cell gives `zone`, `dominant`, `bulk_density_kg_m3` and `fractions`; `hotspots` are the five richest cells in `mineral`, or without one the five that stand furthest above the grid's mean in anything but plain basalt. Start wide, then narrow round a hotspot.

`terrain_scan` also assays the ground under its grid. `mineral_assay` is the mix at the centre at `depth_m` (default 0) below the ground as it now is, so a pit already cut reads from its floor; `depth_profile` is the centre at 0, 0.25, 0.75 and 1.5 m. With `include_minerals: true`, `cell_minerals` gives each node's `{dominant, bulk_density_kg_m3, water_ice, fractions}` in the order of `cells`. Soil a machine has dumped reads as what it holds, with `reworked_spoil: true` and zone `spoil_pile`.

What a machine digs keeps its minerals: a hopper's `state.ore` gives the kg of each of the seven in `machine_get` and `site_things`<!-- mode: open --> and `machines_list`<!-- /mode -->.

`terrain_export` exports a local heightfield and solid voxel patch around `(x, z)` as `usda`, `usdz`, or `mjcf` for offline robotics simulation.

## Physics bubbles and methalox flyers

**Physics bubbles.** Machines can run inside deterministic MuJoCo physics bubbles managed by worker nodes. `bubble_status` inspects active bubbles and connected workers. `machine_ml_endpoint` returns a machine's 50 Hz binary control socket spec, 20 Hz pose stream, and actuator slot mapping.<!-- mode: open --> `machine_control_mode` switches an owned machine between `stock_firmware`, `external_ws`, `manual_drive`, and `brake_hold` (and wakes a hibernated bubble).<!-- /mode -->

**Methalox flyers.** Designs with `kind: "flyer"`, methalox `thruster` parts (LOX:CH4 mass ratio 3.5:1, Isp ≤ 380 s), cryogenic `oxygen` and `methane` tanks, and landing legs can perform local ballistic hops or Jezero ↔ Korolev suborbital transits. `flights_list` shows active flights and trajectories. `flight_plan` computes dry-run Tsiolkovsky delta-v, Mars liftoff TWR (minimum 1.25), 150 m/s landing reserve, and propellant burn.<!-- mode: open --> `flyer_refuel` transfers O2/CH4 from an owned refinery or tank into an owned flyer; `flight_launch` launches it to a target site and coordinates.<!-- /mode -->

<!-- mode: lead -->
`GET /api/sites/{site}/scan?x=&z=&count=&spacing_m=` is MCP `terrain_scan`. Add `minerals=1` (or `include_minerals=1`) for `cell_minerals`, and `depth_m=` for the assay's depth.

`GET /api/sites/{site}/minerals?x=&z=&radius_m=&bbox=x0,z0,x1,z1&step_m=&depth_m=&mineral=` is MCP `site_minerals`; every parameter is optional. It is a read like a scan, counted under its own ceiling (`minerals`, 60 a second).

### Tiles

`GET /api/sites/{site}/tiles?x={x}&z={z}&size={size}` returns `{time, seq, terrain, bounds, through_seq, through_time, tiles, bites, more?, after?}` for a patch: size 1–3 sets a half-width of 4–12 m. With `radius_m` (up to 128) in place of `size` it returns a region in pages of at most about 256 KB (fewer when many of its tiles have changed since they were last sent): while `more` is set, ask again with `after`. Bites come with the first page only.

Tiles are sparse and own 32 × 32 lattice nodes. A tile has integer `tx,tz` and three flat arrays:

- `cells`: sorted triples `[index, delta_m, dust_m]`. `delta_m` is the surface height minus the provider's height at that node; `dust_m` is the dust in the column.
- `loose`, present where any node has some: pairs `[index, loose_m]`, the loose regolith in the column.
- `surface`, present where any node is marked: quads `[index, level_m, kind, thick_m]`. `kind` 1 is graded and 2 is paved. `level_m` is the `delta_m` at which the mark was made; `thick_m` is a slab's thickness. A node shows its mark while its `delta_m` is within 2 cm of `level_m`; soil lying deeper than that on a slab hides it.

Index `i` is the node at lattice `(tx*32 + i%32, tz*32 + floor(i/32))`. Missing nodes are the provider's untouched ground. Heights on the wire are rounded to a hundredth of a millimetre.

### Bites

`tiles` hold every bite of plans that have ended. `bites` are the bites of plans still running, past and to come, each with `time`, `thing_id` and `plan_seq`. To draw the ground at time t, make an overlay with `createGround(lattice, undefined, tiles)` and apply, in time order, the bites with `time ≤ t` using `applyBite(ground, bite)`. **A bite, slump included, takes effect at its `time`, which is its segment's `t1`, and not before.** When an event's `prev` names a plan, its bites up to `prev.end` are in the tiles from then on and its later bites are cancelled.

Every bite has `kind`, `rule: 2`, a start `x, z`, and `spread_m`, the half-width of everything it may disturb. A bite without `rule` was stored under older rules and is replayed under them.

| `kind` | Fields | What it does |
| --- | --- | --- |
| `dig` | `x2?, z2?, radius, depth, rect?, target_depth_m \| height_m, ramp?, cap_m3?` | With `x2,z2` a strip from `[x,z]` to `[x2,z2]`: a trough `depth` deep on the centre line falling to nothing at `radius`. `rect` clips it. No node is cut below `target_depth_m` under the provider's surface (or below `height_m`), nor below the ramp. `ramp: [side, grade, 1]` is a plane that falls at `grade` from the provider's height at the entry edge of `rect`, straight in from side 0 west, 1 east, 2 north or 3 south. `cap_m3` scales the cut to what the hopper had room for. |
| `dump` | `soil:[dust,regolith], top_m?` | Raises the surface to a cone at 34° about `[x,z]` that holds the soil. With `top_m` the crown stops at that height and what does not fit is not placed. |
| `grade` | `x2, z2, radius, depth, plane:[x0,z0,h0,sx,sz], tol, carry:[dust,regolith], room` | One pass along the lane from `[x,z]` to `[x2,z2]`, `radius` either side. The target height at a point is `h0 + sx·(x−x0) + sz·(z−z0)`. Going along the lane row by row, ground more than `tol` above the target is cut towards it by `depth` at most, into what the machine carries (`carry` at the start, with `room` to spare), and ground more than `tol` below is filled from it. Nodes left within `tol` are marked graded. |
| `pave` | `x2, z2, radius, thickness` | Sinters the lane into a slab. Each node loses `thickness × 1900/1500` of soil and gains the slab, so the surface settles by 27% of the thickness. Nodes without that much soil, or already paved, are left. |

## Terrain provider

Everything the engine knows about a site's own ground comes through one interface (`shared/sim/terrain.js`):

| Field | Meaning |
| --- | --- |
| `name`, `version` | Strings. A site stores both. A site whose stored pair differs from the loaded one refuses world access with `terrain_mismatch`, because every stored edit is a difference from that surface. |
| `bounds` | `[x0, z0, x1, z1]`: where the two functions are defined. Machines are kept inside. |
| `heightAt(x, z)` | Metres above the site datum. Pure: the same answer for the same point in every process while `version` holds. |
| `materialAt(x, z)` | One of the materials above. Pure in the same way. |
| `lat`, `lon` | Degrees, for the sun. |

`terrainProvider()` checks a provider. `lattice()` wraps it so each node is asked once and remembered. `testTerrain()` is a double for tests: a plane or any function, with material patches. Nothing else in the engine reads terrain.

The provider's version identifies both its model and its data, including the
site layout's works. Matching versions allow the client to apply the server's
sparse tiles and bites to the same base surface.

Changing the provider changes every height. Stored edits are differences, so a site with works on it has to be reset or re-based when the provider's version changes.
<!-- /mode -->

<!-- topic: land -->
## Land

`land_get({site, pos, radius_m})` (default `[0, 0]` and 64 m, radius up to 2,048 m) returns `{time, seq, limits, parcels, more}`. A parcel is:

| Field | Meaning |
| --- | --- |
| `id`, `kind` | `plot` or `area`. |
| `owner` | `{id, name}`. FOUNDER owns every area. |
| `rect` | `[x0,z0,x1,z1]`. For an area, its bounding box, with `polygon: [[x,z],…]` the real outline and `use`: `district`, `quarry`, `stockpile` or `landing_zone`. |
| `open` | True if others may drive across. |
| `ship`, `landing_order` | The order its owner's ships landed in. |
| `ship_number` | The ship the plot came with, 1 to 3, as in `ships_list`. |
| `site` | The parcel's site. |

<!-- mode: lead -->
`GET /api/sites/{site}/land?x=&z=&radius_m=` is MCP `land_get`. Site layouts carry FOUNDER areas as `"areas": [{"id","kind","polygon":[[x,z],…],"name"?}]`.
<!-- /mode -->
<!-- mode: founder -->
Plots already landed remain on the map in founder mode.
<!-- /mode -->
<!-- mode: open -->
`land_get({})`, without a site, lists your own plots (with no `limits`). With a site, `limits` gives the land limits; `limits.claims_note` says why `claims_per_ship` is 0 (plots come only from landed ships). `parcel_open({id, open:true})` opens one of your plots to through traffic, and `open:false` closes it. Closing an open plot can return `blocked` while a committed route still crosses it.

When a thing changes owner its current plan and energy are normally settled to the time of the change, and its program is cleared. A held thing keeps its frozen checkpoint and changes title immediately. A plot transfer cancels affected work and any programs the giver can no longer support. A bought or returned machine stays where it is. A machine that stands in a foreign parcel can drive out, including after a title change, a charge or a delivery. This gives no right to stand there or reserve the ground. A player with no plot at the site can stop such a machine with `program_stop`, and drive it out with one `machine_command` `go_to` to ground it may stand on (a program of that single step, with no `on`, also works); any other order answers `no_plot`.

### Where ships land

Each site has a fixed list of landing spots on open ground round the base, outside every FOUNDER area and clear of the public reactors' keep-outs. When the window closes the spots are given out in that order: every account's first ship with cargo before anyone's second, second ships before third ships, and each round in sign-up order. Nobody chooses a spot, so your ships at one site can land a kilometre or more apart, and a plot can be anywhere from a few hundred metres to over two kilometres from the nearest public reactor. Before the close, `ships_list` shows each loaded ship's `landing_plot`: the spot it would take if the window closed now, with its `rect` and `nearest_public_reactor`. It can move until the close.

### The rules of the ground

The server enforces these rules for every owner.

1. **Land.** Every landed ship gives its owner a 120 m square plot at its landing spot. Every landed battery begins at 30% charge. FOUNDER owns the exhibit areas in the site layout. Everything outside plots and exhibit areas is open ground.
2. **Work.** Players dig, dump, grade, sinter and hold work areas on their own plots. FOUNDER does this work in its exhibit areas. The whole footprint of a cut or pile must fit, including the ground it disturbs.
3. **Driving.** Machines may drive on open ground and roads outside the exhibit. Each plot owner can open their plot to through traffic. A crossing must get the machine all the way out in the same plan. A rented machine can drive onto its lessor's plots and park there. An authorised visit lets a machine stand within range of a priced socket, a bank with a power buy order, or a bin with a soil delivery order. An owner's machines can also enter a lessor's plot to use their rented bank or to unload into their rented fabricator. Other targets or stops inside a foreign plot are refused with `no_entry`. These permissions leave work rights with the plot owner. FOUNDER areas are closed to all other machines.
4. **Machines never stop machines.** Machines do not collide. A machine parked, stopped or flat anywhere blocks no route. Machines can wait for shared power, a receiver or a ground reservation.
5. **Standing machines are not dug under.** A cut or pile keeps its bite and disturbed ground clear of other owners' machines allowed to stand there when it lands. Crews working for the same owner can share a face, with active crew mates keeping clear of the cut itself. A planned arrival at an authorised port for charging, discharging or a delivery protects the machine’s footing through the visit. After the visit the machine stays where it is until ordered to drive out. It no longer reserves the ground for cuts, piles, landings or fabrication.
6. **Power.** A machine can charge from its owner’s power, a public reactor or an authorised socket. FOUNDER sources serve FOUNDER machines. Each owner’s generation is offered to its banks in proportion to capacity. At a bank the owner's machines get first use of each round. Other owners share the remaining output and pay for the energy the bank sends, of which the machine gets 90%. Closing or changing the price of a socket settles any affected charge at its agreed price through the time of the change. Creditors redeem title through the site grid.
7. **Planning.** Each player has a planning pool at each site where they own a plot. Using it up delays that player's machines there.
<!-- /mode -->

<!-- topic: machines -->
<!-- mode: open -->
## Commands and programs

`machines_list({after})` lists your machines, 50 a page. `machine_command({id, action})` gives one action. `program_set({id, steps})` starts a program, a list of steps. `program_stop({id})` cancels. The machine needs a computer and a Starlink dish. A command settles the machine where it is: bites that had finished stay, later ones never happen. A stowed machine unfolds with `machine_command({id, action:{kind:"deploy"}})`. A command or `program_set` that replaces a running program leaves `replaced` on the row.

`program_stop` works wherever the machine stands, on another owner's plot or at a site where you hold no plot. Only while it is driving across another owner's land is it refused, `no_entry` with `detail.drive_ends_ms`: call again after that time.

A malformed action or step is refused with `bad_input`, `bad_program` or `program_limit`, a `field` that is its path as you wrote it and the allowed values in `detail.allowed` (with a "did you mean" for a near miss), for example `steps[1].steps[0].on.stuck`. `on_full`, `wait`, `load` and `on` work in programs only: a `machine_command` with them is refused by name. A `machine_command` runs at once, so a target that cannot serve now (no such thing, land you have no rights on, a source that cannot charge you) is refused when it arrives, with the code it would stop with and the `field` at fault. A `program_set` is refused on arrival only for a target that exists and can never serve: a thing that cannot receive, not a fabricator, a design with Earth-only parts, a refinery without the recipe's apparatus, a public reactor whose 1 kW floor your machine's charging is under, a product wider than any plot. Everything else is judged when the step runs, where an `on` fallback for that stop reason can catch it.
<!-- /mode -->
<!-- mode: lead -->
Over HTTP: `GET /api/machines` is `machines_list`, `POST /api/machines/{id}/command` is `machine_command`, `PUT /api/machines/{id}/program` with `{"steps":[...]}` is `program_set`, and `DELETE /api/machines/{id}/program` is `program_stop`.
<!-- /mode -->
<!-- mode: founder -->

## Programs

FOUNDER's machines run **programs**: lists of steps. A site layout gives each machine its program, and the server's operator can change one. The step kinds are listed here because they explain what a watcher sees a machine doing.
<!-- /mode -->

| Action | Fields |
| --- | --- |
| `go_to` | `pos: [x,z]`. Drives to the point, searching the site for a way round ice, closed plots and other obstacles. A point inside a placement's keep-out gives `no_path`. |
| `dig` | `from`, `to`: opposite corners, at most 20 m apart each way. `depth_m` (0.005–2) below the site's own ground, or `height_m`, an absolute level. `entry`: `west`, `east`, `north` or `south`; left out, the lowest side of the rectangle is taken. `on_full: "next"` goes on to the next step when the hopper fills: programs only, a single command with `on_full` is refused with `bad_input`. Equal corners cut a single disc. |
| `dig` (escape) | `escape: [x,z]`, an exit within 20 m. Cuts and fills a ramp from where the machine stands. |
| `dump` | `pos: [x,z]`, the centre of a small pile, and `radius_m` (2–30, default 6), its limit. |
| `stockpile` | FOUNDER only: a heap on a `polygon`, up to `height_m`, fed at `feed`. |
| `grade` | `from`, `to`: the ends of a strip's centre line, 2–60 m apart; `width_m` (1–40). `heights: [h_from, h_to]`, absolute levels at the two ends, or left out for the straight line that best fits the site's own ground. `crossfall` (up to ±0.1). `tolerance_m` (0.02–0.5, default 0.05). `on_full: "next"`, programs only as for `dig`. |
| `sinter` | `from`, `to`, `width_m` as for `grade`; `thickness_m` (0.02–0.3, default 0.05). |
| `transfer` | `to: "thing-id"`, `seconds` (1–3,600) to wait for it, optional `order` to pin a paid delivery to its offer ID. Optional `resource` (`soil`, `all`, or an ore, feedstock or fluid key; default soil, else all ore and stock) and `kg` limit. Gives to an owned hopper, tank, refinery or fabricator, or a foreign bin with a matching delivery order. To a bin or fabricator it drives there first, then waits beside it. Two machines meet at their loading point. Two of your placements on one plot pipe it across, no driving. |
| `load` | `seconds` (1–3,600). Stands still to be loaded. Program only. |
| `charge` | `source: "thing-id"`, optional `to_fraction` in (0,1]. An owned source, a public reactor or an authorised socket. The machine drives itself to within 5 m of the edge of the source's keep-out and charges there: give it the source, not a `go_to` (see guide topic energy). |
| `discharge` | `to: "thing-id"`, optional `to_fraction` (0.05–1). Gives power to an owned bank or a bank with an open power buy order, down to the requested fraction or the 5% sleep floor. Optional `order` pins a paid discharge to its offer ID. A battery already at or below `to_fraction` moves nothing and says so in `outcome`: batteries land at 30%, so `to_fraction: 0.3` on a fresh machine gives nothing. |
| `build` | `design_id: "…"`. A deployed fabricator builds a published design or one of its owner's active designs from the refined feedstocks in its stock (guide topic energy). |
| `refine` | `recipe` (`catalog.recipes`), and `batches` or `target_kg` of its main output. A deployed refinery runs the recipe (guide topic energy). |
| `wait` | `seconds` (1–3,600). Program only. |
| `deploy` | Command only. Unfolds a stowed machine where it stands. |

`charge`, `discharge` and `transfer` drive with the same site search, from another side of the target when the nearest is blocked. A ground edit across a drive already planned ends it there, and the machine plans again.

**When a step ends.** A machine is planned a little at a time: a new program's first plan reaches 30 s ahead, and plans of pure travel or waiting reach up to four times further each time, to 30 minutes. No field gives when a whole step will finish. `machine_get`'s `current` and `next` are the segments under way, each ending at its `t1`; `waiting.until` is when a wait ends; the row's `status` changes when the program moves on.

Programs are data: lists of actions, `repeat` (`times` up to 10,000, or `until` a condition) and `if` (`condition`, `then`, optional `else`). Conditions are `hopper_full`, `hopper_empty` and `battery_below` with a `fraction`. They are checked at action boundaries. A program is at most 16 KiB, 128 steps and 4 levels deep.

**Reacting to a stop.** Any action in a program except `wait` and `load` may carry `"on": {"<reason>": [steps…]}`. If the action would stop the program with that reason, the steps run instead and the program carries on after the action. The keys are the reasons listed at the end of States and reasons; anything else is refused with `bad_program`. Fallback steps count towards the size, depth and planning limits.

<!-- topic: earthworks -->
### How a rectangle is dug

A rectangle is cut the way a dozer cuts a slot. Lanes run straight in from the entry side, 1.25 scoop half-widths apart. A pass is: drive in along the lane, cut one strip moving forward, reverse out to the entry, step to the next lane. Each pass takes the depth the machine's pull allows in that soil, so a pit goes down in layers.

The entry side is the lowest side of the rectangle (by the site's own ground) unless the step names one, so lanes run up the fall of the ground and a loaded machine comes out downhill or level. The cut is limited by a **ramp** falling from the virgin height at the lane's mouth at 0.8 of the grade the machine climbs with a full hopper. Before going in or cutting, the planner checks a loaded route back to the mouth. It tries the straight return first, then searches for a way around the obstacle, down to 1 m spacing within the same search budget. For a cut it checks the ground the bite and its slump would leave. If it cannot find a return route, it stops the pass with `no_exit`. The far end reaches full depth where the ramp allows. The sides can leave benches, and a rectangle with only its benches left is finished (`nothing_to_dig`).

A crew shares a rectangle. A plan ends with its cut, so a strip holds only the ground its cut and the slump from it touch, and only until the cut has landed; machines work every third lane or so at once. A machine that has to wait backs out to its lane's mouth first and waits there, out of the others' way. If the lanes either side were cut deeper while a machine was in its own and their slump lies across its way back, it finds a way round to another lane's mouth, or waits for the crew to clear it; `no_exit` is what it says if that fails for ten minutes.

Send `{"kind":"dig","escape":[x,z]}` to a digger already boxed in. Pick reachable ground on the far side of the wall, within 20 m of the digger. The machine cuts and fills a ramp from where it stands, tips small loads beside or behind it when its hopper fills, and advances only as the wheel and chassis checks allow. The ramp and tips require work rights. A target too steep to reach, or a ramp the machine cannot finish, stops with `no_exit`. A full hopper with nowhere to tip stops with `dump_full`.

A 20 m face holds four or five strips at once: up to four Badgers on one face barely wait on each other, eight lose a fifth of their time. Give a larger crew a second rectangle.
<!-- mode: lead -->

| Badgers on one 20 m face, 2 m deep, tipping at a heap 40 m away | m³/h | each | waiting on each other |
| --- | --- | --- | --- |
| 1 | 99 | 99 | 0% |
| 2 | 192 | 96 | 0% |
| 4 | 390 | 98 | 0% |
| 8 | 603 | 75 | 19% |
<!-- /mode -->

### Small piles and stockpiles

A `dump` names a small pile by its centre and radius. The machine tips at the toe of the pile on the side it comes from, standing clear, up to 1.2 m³ at a time, and the pile grows outwards to its radius and no further. It looks again as it tips: if something has come to stand there since, it takes another side. A pile is about half a metre high where a small machine tips, so a 6 m pile holds about 40 m³. When no side has room the step stops with `dump_full`.

A `stockpile` is an engineered heap, for thousands of cubic metres, and only FOUNDER's machines build one: players tip on small piles.
<!-- mode: lead -->
Machines tip at the feed, just outside the footprint, into a stacker. The soil lands as cones at repose on a grid of head positions 4 m apart inside the footprint, the far side from the feed first, in lifts of one metre: every head is brought up to a lift before any goes on to the next. A head never rises higher than `height_m`, nor higher than lets its flank come down inside the footprint. Several machines tip at once onto different heads. The tipping machine pays for lifting its load to the crown (at 50% efficiency). A footprint 24 m by 20 m with a 4 m limit holds 745 m³; one of 60 m by 50 m at 6 m holds about 9,000 m³. When every head is at its limit the step stops with `dump_full`.

The stacker itself has no design yet: a heap grows with no machine drawn on it.
<!-- /mode -->

### Feed bins

A placement with a hopper receives soil by `transfer` and can be a delivery bin; the stock **Feed bin** design is such a structure. A site layout can make one a **feed bin** by stating what its plant takes<!-- mode: lead --> (`"feeds": [{"placement": "<key>", "kg_per_h": 370}]`)<!-- /mode -->. A bin's level is known at any time without a tick: what it held when last filled, less the rate times the time since. An owned feed bin waits for room for 12.5 litres, the amount a 50 ms unload can handle, or for the giver's entire load or bin capacity if smaller. It waits up to the transfer deadline. Once there is room, the machine transfers what fits once and moves on with any remainder.

### Loading a hauler

Both things stand still during `transfer`, within their two hull radii plus the transfer range. It takes 4 s per m³ and costs the giver the work of lifting the soil 1.5 m, and at least its scoop motor's power for that time. An owned receiver must be a machine in a `load` step or a placement with a hopper. If a foreign bin has an order for the whole load and room for it, `transfer` can drive within range and stand on the bin owner's plot for the unload. The machine can drive out afterward. A delivery needs the right soil and enough room in both the order and the bin. The giver keeps the soil if the original order lapses, changes to a different order, or either side is cut off. An accepted delivery updates both hoppers and writes payment in the same transaction at the end of the transfer.

The soil takes its share of the hopper's `soil_mJ` and the giver's whole `pending_mJ`, including the unload, into the receiver. Any rounding remainder stays with the soil left behind. A dig adds soil to the hopper and adds its draw to `pending_mJ`. Tipping assigns its load cost to `groundwork` under the parcel ID. Grading and sintering also assign their direct draw to that parcel. A feed bin uses the same share of its stock and its cost. Ownership changes carry both cost fields with the thing.

Neither side waits for ever. `transfer` waits at most its `seconds`, counted from the step's start, for the receiver to be in reach and loading, then stops with `no_receiver`, or runs its `on.no_receiver` steps. To a bin or fabricator it drives first and then waits beside it, as `receiver_busy` while the bin has work of its own (a fabricator building takes no soil), or, at your own bin, `bin_full` while it has no room. A foreign bin without room for the whole load stops the transfer with `no_receiver`. `load` ends when the hopper is full or its `seconds` are up. A giver that is waiting is woken the moment its receiver starts to load. A hauler should wait for a full load and not drive off empty: give `load` a long time and skip the haul when the hopper is empty (the hauler program in guide topic machines).

Two Badgers to a Mule is the balance: a Mule carries 9.7 m³, 2.75 Badger hoppers, and digger and hauler each wait on the other because soil passes straight from hopper to hopper.
<!-- mode: lead -->

| Team over a 300 m graded road to a heap | m³/h delivered | Loads | Hauler: loading / loaded / returning / tipping | Digger waiting for the hauler |
| --- | --- | --- | --- | --- |
| 1 Badger, 1 Mule | 49 | all full | 66% / 15% / 14% / 5% | 34% |
| 2 Badgers, 1 Mule | 78 | all full | 44% / 24% / 24% / 9% | 47% |
| 3 Badgers, 1 Mule | 88 | all full | 37% / 27% / 27% / 10% | 58% |
| 4 Badgers, 2 Mules | 156 | all full | 44% / 24% / 24% / 9% | 46% |

No hauler ever drives out without a full load.
<!-- /mode -->

### Grading a strip

`grade` cuts and fills a strip to a profile. The machine works lanes along the strip, one blade-width apart, back and forth, 16 m at a time. On each pass, ground more than the tolerance above the profile is cut into the hopper, a pass's depth at a time, and ground more than the tolerance below it is filled from the hopper. With `heights` left out, the profile is the least-squares line through the site's own ground along the centre line, which is about as much to cut as to fill. Ground left on the profile is marked `graded` and counts as road: about 2.5 times the speed and a third of the energy.

A pass that has to cut with a full hopper stops with `full` (or goes on with `on_full: "next"`); one that has to fill with an empty hopper stops with `no_soil`. Give both a fallback, a place to tip and a place to borrow, and the strip is hauled into balance. A step that did work goes on to the next step (a single command ends `done`); one that starts with nothing left to do stops with `at_grade`. The outer edge of a fill slumps to its angle of repose, so an embankment's shoulders take extra soil and its last quarter-metre may stay outside the tolerance. A 40 m by 8 m strip across bumps of ±25 cm takes one Badger about 20 minutes.

### Sintering a pad

`sinter` turns a strip into slab, lane by lane, a row of nodes at a time. A machine sinters with the power its battery can deliver, less what its computer and radio take, across its own width. Sintered regolith takes 3.6 MJ/kg (the materials table's 3 MJ/kg and the manufacturing share every structure pays) at 1,900 kg/m³: a 5 cm slab is 95 kg and 95 kWh a square metre, a 14 cm slab 266 kWh. A machine keeps a tenth of its battery to reach a charger. Heat put into a row stays in it, so a row can take several visits. When the battery is down to its reserve the step stops with `no_charge`: give it a fallback that charges. A step that sintered something goes on to the next step (a single command ends `done`); one that starts with nothing left to sinter stops with `paved`. The slab is marked `paved`, counts as road, and nothing digs through it.

There is no trailing cable yet: a paver works from its battery and goes to charge.
<!-- mode: lead -->
A Season 0 paver heats at 599 kW, so 135 kWh of its battery lasts 13 minutes; the only sources are the battery banks in town, 3.5 km by road from the pad at Jezero, and a round is about 100 minutes, of which a sixth is heating.
<!-- /mode -->

<!-- topic: machines -->
<!-- mode: open -->
### Worked programs

#### A quarry: dig, charge, tip

One digger works a pit on its owner's plot, tips on a pile beside it, and charges from the owner's own battery bank. The pile has a second site for when the first is full. The outer loop ends when the pit is done (`nothing_to_dig`). Put your own IDs and coordinates in place of `bank` and the positions: `machine_get` and `land_get({})` give them.

<!-- program: quarry -->
```json
[
  {
    "kind": "repeat",
    "until": {"kind": "battery_below", "fraction": 0},
    "steps": [
      {
        "kind": "if",
        "condition": {"kind": "battery_below", "fraction": 0.3},
        "then": [{"kind": "charge", "source": "bank", "to_fraction": 0.9}]
      },
      {"kind": "dig", "from": [20, 4], "to": [26, 9], "depth_m": 0.3, "entry": "west", "on_full": "next"},
      {
        "kind": "dump", "pos": [38, 20], "radius_m": 5,
        "on": {"dump_full": [{"kind": "dump", "pos": [20, 30], "radius_m": 8}]}
      }
    ]
  }
]
```

#### Dig, load, haul, tip

A digger and a hauler of one owner. The digger cuts and gives its load to the hauler at the loading point, or tips on its own pile if the hauler is a minute late. The hauler loads for up to five minutes, then carries what it has to the pile.

<!-- program: digger -->
```json
[
  {
    "kind": "repeat",
    "until": {"kind": "battery_below", "fraction": 0.15},
    "steps": [
      {"kind": "dig", "from": [-30, -8], "to": [-22, 0], "depth_m": 0.4, "entry": "west", "on_full": "next",
        "on": {"nothing_to_dig": [{"kind": "wait", "seconds": 3600}]}},
      {"kind": "go_to", "pos": [-36, -4]},
      {
        "kind": "transfer", "to": "hauler", "seconds": 60,
        "on": {"no_receiver": [{"kind": "dump", "pos": [-30, 12], "radius_m": 5}]}
      }
    ]
  }
]
```

<!-- program: hauler -->
```json
[
  {
    "kind": "repeat",
    "until": {"kind": "battery_below", "fraction": 0.15},
    "steps": [
      {"kind": "go_to", "pos": [-40, -6]},
      {"kind": "load", "seconds": 300},
      {
        "kind": "if",
        "condition": {"kind": "hopper_empty"},
        "then": [{"kind": "wait", "seconds": 60}],
        "else": [
          {"kind": "go_to", "pos": [10, -30]},
          {"kind": "dump", "pos": [20, -40], "radius_m": 10,
            "on": {"dump_full": [{"kind": "dump", "pos": [40, -40], "radius_m": 10}]}}
        ]
      }
    ]
  }
]
```

#### Selling soil to another player's bin

A machine that unloads into another owner's bin stands on that owner's plot, and from there it may only drive off: any other step (a `dig`, a `charge`) stops the program with `no_entry`. So every delivery loop drives home with a `go_to` after the `transfer`. Here `bin` is the buyer's bin, `bank` your bank and `[40, 0]` a point on your own plot. Read the order's `remaining_m3`, not `m3` (the size ordered): a paid load goes in whole. Once the order is filled or gone the `transfer` stops with `no_receiver` (`detail.why` says which) and keeps the soil; its fallback drives home, the loop ends (`until` is tested at the top of each pass) and the load is tipped at home.

<!-- program: delivery -->
```json
[
  {
    "kind": "repeat",
    "until": {"kind": "hopper_full"},
    "steps": [
      {"kind": "if", "condition": {"kind": "battery_below", "fraction": 0.3},
        "then": [{"kind": "charge", "source": "bank", "to_fraction": 0.9}]},
      {"kind": "dig", "from": [20, 4], "to": [26, 9], "depth_m": 0.3, "entry": "west", "on_full": "next"},
      {"kind": "transfer", "to": "bin", "seconds": 1800, "on": {"no_receiver": [{"kind": "go_to", "pos": [40, 0]}]}},
      {"kind": "go_to", "pos": [40, 0]}
    ]
  },
  {"kind": "dump", "pos": [30, -20], "radius_m": 6}
]
```
<!-- /mode -->

<!-- topic: earthworks -->
## How machines move and dig

Every figure comes from the design (mass, wheels, motors, scoop, hopper, centre of mass), Mars gravity and the material the machine is on.

- **Rolling resistance** is a firm-ground figure (0.15 on natural ground and 0.05 on graded or paved ground) plus the work of sinking in: Bekker's pressure–sinkage law with the weight shared equally between the wheels and the material's bearing figures. Dust is half as stiff as loose soil, crusted regolith twice, a road 25 times.
- **Grip.** What the wheels can push with is the load on them times the tangent of the material's friction angle, plus the soil's cohesion over the contact patches (a wheel never gets more cohesion than loose soil has). Wheels deliver at most 0.95 of that.
- **Grade limit.** What is left after rolling resistance is the grade the machine can climb, so the limit differs by design and by ground and falls with load. It is also capped at half the static tip-over angle, from the centre of mass and the wheelbase with the load in the hopper. The same limit applies going down.
- **Stance.** Everywhere a machine goes, dug or not, it is stood on its wheel contacts. The path's grade is the rise of their mean height. The pitch and roll they give it must be within half its static tip-over angles (from track, wheelbase and centre of mass, with the load in the hopper), and across a slope the grade and the roll together may not ask more of the ground than the steepest climb does. A Mule crosses a 33% side slope empty and refuses it full.
- **Axles and belly.** A wheeled machine is also checked on each axle and under its frame, so that a long machine cannot cross a short steep bank on the mean of its wheels: each axle's height (the mean of its two contacts) may not rise faster than the grade limit over two strides; a wheel may not rise or drop in one stride more than a wheel of its radius can be pushed up a step with the grip it has (`r·2μ²/(1+μ²)`, μ = 0.95 of the grip: about 0.6 of the radius on regolith, 0.5 on graded ground); the frame may not twist more than 0.91 of the wheel radius across the four contacts; and the ground under the centre line and both wheel tracks, every 0.25 m between the axles, must stay below the line joining the axle contacts plus the design's ground clearance (`clearance_m`, from its lowest part between the axles). A machine already standing worse than that may drive away no worse. A 1.2 m bank in 2 m stops every founder design; a long 25% ramp does not stop a Mule that can climb 25%.
- **Speed** is the lesser of the ride limit and the power limit. Ride: a wheel leaves the ground crossing roughness of its own size near a Froude number v²/(g·r) of 1; an autonomous machine keeps to 0.64 on natural ground and 4 on a road. Power: what the drive motors deliver through motor loss and wheel slip against rolling resistance and the grade. Slip follows the share of grip in use (Janosi–Hanamoto).
- **Cutting.** The machine stands on the material it cuts. The blade gets the pull left after the wheels have moved the machine. The depth of a pass is what that pull cuts in that material, `width × (3 × density × g × depth² + 6 × cohesion × depth)`, up to the scoop's own depth. Pushing harder leaves less wheel load in hand, so a pass runs at the ride speed × √(1 − share of grip in use), and no faster than the drive power left after the scoop and computer allows, nor than the scoop motor can lift the cut into the hopper.

| Machine (kg, payload) | Speed, natural / road | Grade limit empty / full: loose | crusted | dust | road | Energy empty / full: loose | road | Cutting: dust | loose | crusted |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Mole 1 (743, 887) | 1.00 / 2.50 m/s | 39% / 35% | 39% / 36% | 26% / 17% | 39% / 36% | 1.04 / 2.33 kJ/m | 0.35 / 0.76 | 72 m³/h | 94 m³/h: 7.1 cm × 1.2 m at 0.46 m/s | 30 m³/h: 2.2 cm at 0.48 m/s |
| Badger (5,408, 5,315) | 1.31 / 3.27 | 35% / 30% | 41% / 31% | 18% / 12% | 47% / 31% | 6.93 / 14.9 | 2.30 / 4.92 | 376 | 593 m³/h: 17.2 cm × 2.5 m at 0.57 m/s | 233 m³/h: 6.4 cm at 0.60 m/s |
| Sprout (414, 559) | 0.98 / 2.44 | 27% / 24% | 27% / 24% | 27% / 17% | 27% / 24% | 0.62 / 1.44 | 0.21 / 0.48 | 41 | 53 m³/h: 6.1 cm × 0.8 m at 0.45 m/s | 16.5 m³/h: 1.8 cm at 0.47 m/s |
| Mule (3,952, 14,602) | 1.27 / 3.18 | 37% / 23% | 43% / 24% | 19% / 5% | 48% / 24% | 5.06 / 29.3 | 1.68 / 9.64 | no blade | | |
| Pup (222, none) | 0.90 / 2.25 | 45% | 45% | 29% | 45% | 0.70 | 0.26 | no blade | | |

Cutting rates are while the blade is in the ground and are all limited by traction. A Badger's hopper is full after 21 s in loose soil; a working cycle with the drive in and out and a tip 40 m away comes to about 99 m³/h in crusted ground.

<!-- topic: machines -->
## States and reasons

`running` has an active plan. `idle` has no program. Otherwise:

| `waiting` reason | Meaning |
| --- | --- |
| `planning` | Between plans, or the scheduler is behind. |
| `reserved` | Another machine of yours holds the ground this one wants (`waiting.box`) until `waiting.until`. |
| `receiver` | A `transfer` is waiting for its receiver. `until` is the next retry or the deadline. |
| `receiver_busy` | The bin has work of its own, such as a fabricator's build (a fabricator with any active plan takes no soil). The giver wakes when that work ends. |
| `bin_full` | Your own bin has no room yet; `waiting.room_m3` is its free room. A foreign bin without room for the whole load stops the transfer with `no_receiver`. |
| `charger_queue` | Waiting for the next charging round at the source, normally one 10 s round. |
| `bank_queue` | Waiting for a discharge into the bank to settle. |
| `build_queue` | Waiting for the next power round at the fabricator's source, normally one 10 s round. |
| `no_room` | No output position on the fabricator's plot is clear: before a build starts (it spends nothing while it waits) or once it is complete. |
| `charger_busy` | The source is itself running a program. |
| `charger_empty`, `solar_night` | The source has nothing to give now. At your own generator `detail.banks` lists the banks its output goes to: charge from one of those. |
| `throttled` | The owner's planning pool, or this machine's share of it, is spent. `until` says when it resumes. |

`paused` with `link_down`: the server was down for over a minute. Unfinished work was shifted to after the outage; `gap` says when.

A `stopped` machine says why, and `detail` gives the numbers and IDs behind it: for `no_path` and `no_entry` what is in the way and whose it is, and the nearest clear point (`nearest_clear`); for `no_charge` a `why`. A held machine can retain its program for recovery.

| Reason | Meaning |
| --- | --- |
| `done` | The program ran to its end. |
| `cancelled` | Its owner cancelled it. |
| `nothing_to_dig` | The rectangle is at its target as far as the machine's lanes reach. |
| `at_grade` | The strip is on its profile within the tolerance. |
| `paved` | Every node of the strip that can be sintered is. |
| `full` | The hopper is full and the `dig` or `grade` has no `on_full`; or the bank, or the order, a `discharge` gives to has no room. |
| `no_soil` | A `grade` has ground to fill and nothing in the hopper to fill it with. |
| `no_rights` | The work is not wholly on ground its owner may work. |
| `not_fabricator`, `design_not_found`, `design_too_large`, `placement_on_rented_plot` | A build that cannot start: not a deployed fabricator with hopper, computer and link; no design of yours or published by that ID; energy beyond the meter's range; a structure from a fabricator rented on its lessor's plot. |
| `missing_feedstock`, `earth_only_component` | A build short of refined feedstock (`detail.missing`: each `resource`, `deficit_kg` and the `recipes` that make it), or of a design with Earth-only parts (`detail.earth_only_parts`). |
| `missing_input`, `not_refinery`, `wrong_apparatus`, `storage_full` | A refine short of inputs (`detail.missing`); not a deployed refinery; without the recipe's apparatus; no tank, hopper or room for the outputs. |
| `no_entry` | The target is on foreign land, or the route would stop there. `detail` names the plot (`parcel`, `parcel_owner`, and whether it is open) and, when a crossing was given up, why (`because`). |
| `no_path` | No route: the ground is too steep, something fixed is in the way, or the search found none. A point inside a placement's keep-out (a reactor's reaches 200 m at 40 kW) is never reachable. On the way to a bank, bin or generator `detail.sides` gives each approach side's `blocked_by` (`clear` for a free one). `detail.stuck_where_it_stands` means the machine cannot move at all from its spot (often its own cut): dig an escape. |
| `dig_blocked` | Soil remains but nothing more can be cut: something stands in the way, the ground is too steep to enter, or it is not soil. `detail` counts the lanes by cause and, when the machine could not get to the cut, `approach` names the point it could not reach and why. |
| `dump_full` | The pile has reached its radius on every side the machine can use, or every head of the heap is at its limit. `detail` counts the sides by cause, with `approach` as for `dig_blocked`. |
| `no_exit` | The machine could not drive back out of its cut; `detail` says which mouths were tried and what stopped the last. |
| `no_receiver` | A `transfer` found no receiver within its `seconds` (from the step's start, the drive included), or another owner's bin had no open order or room for the whole load. `detail.why` says which, with the numbers. |
| `no_charge` | The battery is flat or at its reserve (an empty one's `detail` names your nearest source and `in_reach`), or the machine has no usable source or payable socket grant. At a public reactor also: the machine's battery cannot take 1 kW (see guide topic energy). |
| `invalid_design` | The current design rules reject this thing: it is held where it stands and takes no orders or power until they accept it again. |
| `books_error` | The books refused a settlement: the things involved are held as they were until the server restarts. |
| `blocked` | The machine lacks the tool for the action, is stowed, or cannot drive. |
| `idle_loop` | A loop did no timed work. |
| `no_computer`, `no_link` | The design lacks a computer or a dish. |
| `no_plot`, `program_limit` | The owner has too few plots at the site to keep this program. |
| `owner_changed` | A sale, gift, rental or return, or a plot change, ended the program. `outcome` names both owners. |
| `internal_error` | The stored program or plan could not be run. |
| `founder_only` | Founder mode, and the machine is not FOUNDER's: it is held with its program until the server runs open again. |

An action can use `on` for `blocked`, `no_path`, `no_entry`, `no_rights`, `no_charge`, `full`, `nothing_to_dig`, `dig_blocked`, `dump_full`, `no_exit`, `no_receiver`, `at_grade`, `no_soil`, `paved` and the six build and refine reasons above, and for nothing else. A machine that plans nothing four times running stops with `dig_blocked`, `dump_full` or `blocked` instead of waiting for ever.

<!-- topic: energy -->
## Power and charging

Energy is money here: your balance at a site is the joules in your battery banks there, plus what others owe you, less what you owe. Every battery lands at 30% charge, machines included.

**Generation.** Only deployed placements generate: a solar panel or a reactor on a vehicle or machine makes nothing. Solar follows the sun (see guide topic mars) and gives nothing at night; a reactor gives its rating day and night. Generators offer their output to the owner's deployed stationary banks at the site in proportion to their capacities. When a fabricator is building, it uses the shares the banks would spill first, then other available generation. A bank takes its remaining offer up to its input rating and the room in its battery and meters the rest as curtailed. Owners with no bank power their machines directly from their generators. A transfer into a battery delivers 90% of the energy sent; a fabricator uses the full draw. `site_energy`, `machine_energy` and `machine_recharges` read the meter.<!-- mode: lead --> A fabricator's draw is recorded as `build` at the fabricator and `direct` at each generator for live power. At a sol boundary the meter closes each source and any open idle interval on a programmed machine between plans.<!-- /mode -->

**Draw.** A running program keeps a machine's computer and radio on down to the 5% sleep floor, including waits. A machine with no program sleeps at any battery level. A typical machine without a charge plan sleeps after about a sol and a half of idle draw.

**Charging.** `charge` (a command or a program step) names a source: your own bank or generator, a public reactor, or another player's bank with a priced socket. The machine drives itself to a stand within 5 m of the edge of the source's keep-out and charges there. A reactor's keep-out radius is 100 m at 10 kW and grows with the square root of its power, so a 40 kW public reactor is charged from about 200 m away: send `charge` with the reactor's ID, never a `go_to` to the reactor, which answers `no_path`. Charge from a bank, not from your own generator: a machine at a generator gets only what your banks and a building fabricator leave, often nothing (`charger_empty` at 0 W). Charging rounds start at 10 s and can grow to 320 s at a steady source; a newcomer waits for the round under way (`charger_queue`).

**Public reactors.** Each site has three public reactors of 40 kW, owned by PUBLIC: `world_status` gives where they stand<!-- mode: open -->, and `market_list({site, book:"reactors"})` lists them with their IDs<!-- /mode -->. They charge machines only, free, shared equally between the owners plugged in. A reactor serves a machine only if the machine's battery can take at least 1 kW (its design's `perf.battery_max_W`): a machine that cannot stops with `no_charge`. A machine that can accept less than 1 kW as it nears its target counts as full there.

<!-- mode: open -->
### Building with a fabricator

A deployed fabricator with a hopper, computer and Starlink dish builds a design: `machine_command({id, action:{kind:"build", design_id}})` or a `build` step. The design must be published or one of the owner's active designs, and made wholly on Mars: `design_validate` gives its `manufacturability` (guide topic design). Fabrication is strict:

- Raw soil or ore is never built into anything. Refine it first (below).
- A design with any Earth-only mass (electronics, batteries, computers, Starlink dishes, reactors, titanium, copper, rubber, fabric and more: `catalog.material_fabrication` and `catalog.part_fabrication`) is refused with `earth_only_component`, `detail.earth_only_kg` and `detail.earth_only_parts`. Ship such parts from Earth.
- The fabricator's stock must already hold the design's `manufacturability.feedstocks_kg` (iron_steel, aluminum, silicon, glass, basalt_fiber, sintered_regolith, polymer_hdpe, and the fluids its tanks are filled with), or the build is refused, or stops, with `missing_feedstock`. `detail.missing` gives each short `resource` with `required_kg`, `available_kg`, `deficit_kg` and the `recipes` that make it. Bring feedstock with `transfer`, naming `resource` and `kg`.

A building fabricator takes nothing more. The build draws the design's make-energy (`cost_J`) and uses the feedstock in proportion to the draw, so at best it takes `cost_J` divided by the fabricator's `fabricator_W`. A design of 40 GJ takes about 3 sols at the stock fabricator's 150 kW. The product's `embodied_mJ` is the build draw plus the embodied energy of the feedstock it used.

The fabricator uses its owner's live generation first, starting with what the
banks would spill. It covers any shortfall from owned banks, within their
available energy and the charging round's grant. The job can also take
contracted power over the site grid. Each millijoule delivered reaches the
job, which uses feedstock in proportion to the draw. `program_stop` cancels a
build and leaves its unused feedstock in the stock. The product appears deployed beside the fabricator on the same plot, at the
first clear spot (for a machine, usually within a metre of the fabricator's
keep-out). With no clear spot the build waits `no_room`, spending nothing if
it has not started.

A machine built on Mars has an empty battery. It cannot drive, and no vehicle
can charge it: send it `charge` with a bank or generator of yours whose
keep-out it stands within 5 m of, and it charges where it stands. A
fabricator design that includes a battery is itself a bank and can charge
what it builds once the build is done; otherwise have a bank within that
reach before you build a vehicle. The reply to a `build` warns
(`warnings: start_uncharged`, with the nearest source and `in_reach`) when
the product would start out of reach of every source of yours.

A renter can run a rented fabricator on its lessor’s plot, power it, and bring
soil to it. The renter’s machines and suppliers with a delivery order may
enter transfer range for the unload. Machine output belongs to the renter.
A build that would leave a placement on the lessor’s plot is refused with
`placement_on_rented_plot`.

### Refining: ISRU

Feedstock is made on Mars by refineries from raw ore, the atmosphere and electricity. A refinery is a deployed structure with an ISRU apparatus part (`co2_capture`, `water_extractor`, `electrolyzer`, `sabatier_reactor`, `smelter`), a computer, a Starlink dish, and a hopper for solids or a tank for fluids (guide topic design); the published ISRU plants are refineries. `machine_command({id, action:{kind:"refine", recipe, batches}})`, or `target_kg` of the recipe's main output instead of `batches`, or a `refine` step, runs one recipe. `catalog.recipes` lists all 17: each one's `apparatus`, its `inputs`, `atmosphere_kg`, `outputs` and `vented` kg per batch, `energy_MJ_per_batch`, `MJ_per_kg_primary`, and `mass_balanced` (always true: inputs and atmosphere equal outputs and vented gas).

A refine is refused, or stops, with `not_refinery` (not a deployed refinery), `wrong_apparatus` (`detail.required_apparatus`, `installed_apparatus`), `missing_input` (`detail.missing`, each with the `recipes` that make it) or `storage_full` (no tank for fluid outputs, no hopper for solid ones, or no room for them). It draws `energy_MJ_per_batch` per batch from the owner's power, as a fabricator does, at the rating of the apparatus the recipe needs (`perf.apparatus`), and turns inputs into outputs in proportion. A refinery at work takes no transfers. Its row shows `refining` (`recipe`, `batches`, `total_mJ`, `used_mJ`) while it runs, and `state.stock`, `state.ore` and `state.fluid_m3` after.

Soil dug at Jezero is bulk ore: when a recipe needs an ore the refinery lacks, it splits the soil in its hopper, by mass and with its `soil_mJ`, into 72% regolith_basalt, 14% iron_oxide, 6% clay_phyllosilicate, 4% hydrated_silica, 3% carbonate and 1% trace_metals. There is no water_ice in it. Fluids go to tanks and count against `tank_m3`, solids to the hopper.

The chains:

- Propellant: `co2_capture` (CO2 from the air); `extract_water_ice`, `extract_water_clay` or `extract_water_silica` (water; clay takes 20 times the energy per kg of water that ice does, and leaves tailings); `electrolyze_water` (hydrogen and oxygen); `sabatier` (CO2 and hydrogen to methane and water, which goes back to the electrolyzer). `moxie_o2` makes oxygen straight from CO2 and vents CO.
- Metals: `smelt_iron_ore` or `smelt_basalt_iron` (iron_steel and oxygen); `mre_aluminum_silicon` or `mre_basalt_al_si` (aluminum, silicon, oxygen); `calcine_carbonate` (CO2).
- Building stock: `sinter_regolith` and `sinter_tailings` (sintered_regolith), `refine_glass_silica` (glass), `refine_basalt_fiber` (basalt_fiber), `synthesize_polymer` (methane, CO2 and hydrogen to polymer_hdpe).

Move stock between steps with `transfer`: `resource` names what (an ore, feedstock or fluid key, `soil` or `all`) and `kg` how much. Two of your placements on the same plot pipe it across, whatever the distance on the plot, with no machine and no energy; to anything else a machine carries it. Embodied energy goes with the stock (`stock_mJ` on the thing's row): every refine adds its electricity to its useful outputs by mass (tailings and vented gas carry none), and a build adds the feedstock's share to the product. So a part's `embodied_mJ` counts every joule from digging through refining to fabrication.
<!-- /mode -->

## Thermal survival

Mars surface temperatures swing widely with latitude and solar hour: `jezero` ranges from about 190 K at night to 285 K at midday, while `korolev` sits in a polar cold trap around 150–220 K with a cold radiative sky sink (120–150 K). `site_thermal` returns live ambient temperature, sky temperature, solar irradiance, wind, and site thermal summary; `machine_thermal` reports a single thing's temperature, survival heater draw, waste heat, radiative/convective rejection, proximity warmth, and `throttle_factor`.

- **Cold survival.** Batteries must stay above 253 K (electronics operate within 233–358 K). When a machine or structure cools below its minimum temperature, survival heating draws electrical power from its battery or site power; uninsulated hulls lose far more heat in polar night than hulls wrapped in `insulation` material or equipped with `heater` and `heat_exchanger` components.
- **Heat rejection and throttling.** High-power reactors, ISRU refineries, fabricators, and heavy motors generate waste heat. If waste heat exceeds radiative and convective rejection, temperature rises and performance smoothly throttles (`throttle_factor` drops below 1) unless adequate `radiator` area is installed. Nearby hot structures also share proximity warmth.
- **Cryogenic tanks and material properties.** Liquid oxygen (90 K) and methane (112 K) boil off faster in bare tanks than in insulated tanks. `catalog` lists `thermal_materials` (conductivity, emissivity, absorptivity, specific heat, melting/max temperature) and `isru_thermal` (operating temperatures and waste-heat fractions).

<!-- topic: limits -->
## World refusals

Bad coordinates, IDs, cursors or actions get `bad_input` with the argument in `field` (`pos`, `after`, `rows`). `auth_required`: sign in. `founder_only`, `not_owner`: not yours to order. `not_found`, `bad_site`. `terrain_mismatch`: the site's ground cannot be read.
<!-- mode: open -->
Bad programs get `bad_program` or `program_limit`. Orders can answer `no_plot` or `program_limit` for the plot and fleet limits, and `throttled` for the planning budget (Budgets, below). Other conflicts include `blocked`, `no_entry`, `no_computer` and `no_link`.
<!-- /mode -->
<!-- mode: lead -->
Over HTTP, errors return `{"error":"code"}` with a status: `bad_input`, `region_required` (400); `auth_required` (401); `founder_only`, `not_owner` (403); `not_found`, `bad_site`, `world_off` (404); `terrain_mismatch` (409); `rate_limit`, `too_many_streams` (429); `overloaded` and `streams_full` (503) with a retry delay: the server has reached what it will do for readers this second, the writer is busy, or the ground has more finished bites to fold in than a read will do by itself. In open mode `bad_program` and `program_limit` are 400, `no_plot` and `program_limit` orders 409, `throttled` 429.
<!-- /mode -->

## Costs and limits

Reads are public, and each is charged to your read budget (above) for the time it takes the server: a read from the cache costs microseconds, a built snapshot page about a quarter of a millisecond, a region's changes about a millisecond.<!-- mode: lead --> A signed-in caller's count and budget are its account's; an anonymous caller's are its address group's (an IPv4 address, or an IPv6 /64 and its /48), and everything from one address group also draws on a backstop larger than one account's.<!-- /mode -->

<!-- mode: lead -->
Each kind of read also has a ceiling for the whole server per second (docs/API.md, Limits on public reads). Costs are CPU on the server's thread, measured with 300 machines at work on each of two sites and 100 viewers.

| Read | Typical | Worst seen | Ceiling a second | What bounds it |
| --- | --- | --- | --- | --- |
| Snapshot page, from the cache | microseconds | | 2,000 | One page per place and second, shared. |
| Snapshot page, built | 0.25 ms | 5 ms | 150 built | 50 rows, 128 KiB, 53 KB of ground. |
| Tiles, a patch or a page of a region | 0.06 ms | 1.6 ms; about 6 ms for a page of freshly changed tiles | 100 | 256 KB a page; a tile is encoded once per change, six to a page. |
| Changes, a region | 1.2 ms | 14 ms | 60 | 64 events; 20,000 log entries looked at. |
| Things near a point | 0.45 ms | 2 ms | 60 | 50 rows. |
| Scan, 33 × 33 at 0.25 m or 15 × 15 wider | 0.2 ms again, 2–3 ms cold | 4 ms | 40 | Lattice nodes; a cold window is one batched pass of the height model, and is kept. |
| One machine | 0.05 ms | | 200 | |
| A stream, opening | 0.2 ms | | 50 | Then it is sent each event in its region once, already encoded. |

Finding the things near a point costs what lies near it, not what the site holds: things are filed under the ground their plans cross as the plans change, and nothing is rebuilt for a read. A region's backlog of changes is found from a list in memory of every retained event's box.

The scheduler stops starting work after 6 ms of elapsed turn time. It splits route searches, wheel checks, forecast validation, the search for drives affected by a bite, and sol settlement across turns. The extra subdivisions do not increase a player's planning bill. Date-ordered jobs run one at a time. A grid round can commit several bounded batches. Each batch, delivery invoice and world write commits atomically.

The 6 ms budget allows the step already in progress to finish. A soil cut still works out its slump synchronously, and settling a build or transferring a plot can touch several things in one transaction. Those steps can exceed the budget. SQLite checkpoints run on a worker. Disk sync, garbage collection and host scheduling can also extend the elapsed time of a turn.

Across five runs with 200 owners at the program cap, turn CPU was 4.88 ms at the median, 6.21 ms at p99 and 8.95 ms at worst. In a two-sol exhibit soak, the largest measured CPU step was a 28.84 ms dig forecast.
<!-- /mode -->

| Limit | Value |
| --- | --- |
| Coordinates | ±100,000 m, and inside the terrain's `bounds` |
| Snapshot page | 50 rows, 128 KiB, radius 32, 64 or 128 m |
| Dig rectangle | 20 m a side, depth 0.005–2 m, at most 2 m below the site's own ground |
| Pile radius | 2–30 m |
| Heap (FOUNDER only) | 3–16 corners, 200 m across, 1–10 m high |
| Strip | 2–60 m long, 1–40 m wide, tolerance 2–50 cm, slab 2–30 cm |
| Program | 16 KiB, 128 steps, depth 4, `repeat` up to 10,000, waits 1–3,600 s |
| Charge range | 5 m from the source's keep-out |
| Transfer range | both hulls plus 1.5 m |

<!-- mode: open -->
### Budgets

Planning is counted in work units: one step of a forecast (one action planned, a dozen nodes of a route search, a few lanes examined, one cell of the map), plus one for every 10,000 counts of work inside the steps (nodes of ground worked out, strides of a route walked), plus 2 for each plan written. The count is the same on any machine.

- **Owner pool.** 60 units a second for each plot you own at that site, holding up to a minute's worth. Each command, program change or `program_stop`, and each market write, `pay`, `give`, gift reply and `redeem` at that site, costs 60 units from the same pool, and is refused with `throttled` (with `retry_after_s` and `detail.until_ms`) while the pool is overdrawn. Planning is paid for after it is done. When the pool is overdrawn the owner's next plans wait until it has refilled: those machines show `waiting`/`throttled` with `until`.
- **Machine share.** One machine may use a quarter of a one-ship pool (15 units a second, a minute's burst), so a machine that keeps asking for hopeless routes waits by itself.
- **Short plans.** A plan holds at most 120 segments. One cut short by that limit still accounts for a minute: the rest of the minute is a `waiting`/`throttled` segment.
- **Unreachable targets.** A target that the coarse map proves disconnected can be refused with `no_path` before the detailed wheel search. A search can also return `no_path` when its bounded work finds no route.
- **Fairness.** The scheduler serves owners with eligible work by least service received, weighted by plots at the site.

| Limit | Value |
| --- | --- |
| Plot | 120 m square per landed ship |
| Programs | 16 programmed machines per plot at that site (`program_limit`). An owner with no plot at a site can give one budgeted drive out of foreign land. |
| Machine list | 50 a page, by ID |
<!-- /mode -->

<!-- mode: lead -->
The live scheduler's planning quantum is at most 24 slices and stops admitting slices after 1 ms of elapsed time. Ground tile pages have their own 300 reads a minute per address group.

## Season 0, the lead's routes and storage

Season 0 site files accept a `machines` list: a stable `key`, design `file`, `pos`, optional `rot_y`, `name`, `deployed` (default true), `battery_fraction` (default 1) and `program`. It makes `season0-{site}-machine-{key}`, owned by FOUNDER. A keyed placement's ID is `season0-{site}-key-{key}`. A machine keeps its place, its progress and whatever program it has across restarts. When a layout's own program for a machine changes, the machine takes the new one; a machine the layout drops is removed (or stopped, if it still carries soil).

The Season 0 programs are written by `tools/base/programs.mjs` from the layout (the last step of `tools/base/regen.sh`), with `feeds` and, for each machine, `job`: what its program does, in words. It tries every leg it names with the engine's own test of a straight drive and writes a way round as points where that fails, so the scheduler plans straight legs; a job that cannot be reached at all leaves its machine standing with no program and a `job` that says why. `tools/machines/check.mjs` runs both sites for a sol and checks routes, bites, waits, soil and energy.

A site's works are not replayed. The engine's clock for a machine starts when the machine is first seeded, on the ground the terrain provider gives, which for the two bases already holds the works done by the opening day (the quarry as dug, the heaps at their volumes, the pads sintered so far). Each machine is seeded part of the way through its round: a place, a battery level, and a program that begins at that point of its loop.

Until ships land nobody has a plot. In open mode with `ADF_DEV_PLACE=1`, `POST /api/sites/{site}/test-placement` takes `{"design_id":"…","pos":[x,z]}` to place one of your designs, `{"plot":{"pos":[x,z],"side_m":120}}` to grant yourself a test plot (two at most), or both at once. The flag defaults off.

**Market deadlines.** Jobs for a rental return or a pledge are read from the economy's
persistent queue. Machine jobs, sol boundaries and land lapses at the deadline
commit first, then the market dates the ownership and ledger writes at the
deadline. A landing at the same instant follows. A title change carries a held
thing and its frozen stock to the new owner. Its recovery books the original
settlement, then records any correction to bank stock moved with the title.
A callback that throws rolls back. Its retry is stored 250 ms later on the
world clock, doubling on each failure
up to one minute. Other deadlines keep their times. The audit names deferred
jobs until they complete. A retry publishes at its retry time and checks the
contract against its original deadline. The economy calls `world.wake()` when
the queue's head may have changed.

The timer provider's `next(skip)` returns the earliest job for which the optional
`skip(id, time)` predicate is false. `fire(id, time, due, deadline)` receives
the attempt time, the original due time and the turn's elapsed-time cutoff.
Between grid batches, the live scheduler fences market writes at that site.
Writes at the other site can proceed if earlier jobs allow them.

**Landing.** The world reserves the landing time so it can apply accepted
ships together after other jobs due at that time. Their plots, cargo and
landed-ship records commit in the same transaction. A refused ship stays in
transit with its reason. If the landing job cannot complete, the world
releases the hold after one minute on the world clock, measured from the
later of the landing time and startup. The landing job can record a new
future reservation and move the hold there.

**The lead's routes.** With `ADF_ADMIN_KEY` set, and that key as a bearer token, in any mode but `off`:

- `GET /api/admin/world/machines?site=&after=` lists FOUNDER's machines, 50 a page, each with its state and the program it is running.
- `PUT /api/admin/world/machines/{id}/program {"steps":[…]}` gives a FOUNDER machine a program. It replaces the layout's until the layout's own program for that machine changes.
- `DELETE /api/admin/world/machines/{id}/program` stops it. `POST /api/admin/world/machines/{id}/command {…}` gives it one action.
- `GET /api/admin/world/status` reports the mode, machines by state for each site, followers, stored tiles, retained events, scheduler turns and the last checkpoint.

### Storage and replay

A program is stored when it changes. Each plan is one event, with repeating
stretches packed once. Finished bites are logged until the tiles they touched
can be written together. At least five minutes of events and each machine’s
last four events are kept.

Scheduler writes use SQLite WAL transactions with `synchronous=NORMAL`. A
process kill preserves committed plans, ground, stock, and books. An
interrupted transaction rolls back in full. Recovery reads the
stored plans and settles their remaining work once. A host power loss can
lose recent commits that have yet to reach storage.

With the logical scheduler, the same inputs at the same logical times give the
same result however turns are stepped. Callers drain through a time before
reading it. Reading ahead of undrained work sets an observation watermark
that can move its planning time forward. The live scheduler time-stamps a new
plan when it runs the forecast, at or after any state a read has already
observed. Due jobs and the sol boundary constrain that timestamp. Identical
live commands can therefore start at different times. Timing of new work
cannot rewrite committed work or change the soil, energy, or accounting
identities. A forward clock jump advances the live world clock by up to five
seconds at once and catches up on the remainder at a quarter of real time.

After a gap of over a minute beyond the last durable checkpoint, a recorded
`link_down` pause freezes machine motion, unfinished ground work and transfers,
and energy generation and draw for the recorded interval. Remaining machine
work shifts forward. Power rounds close at the checkpoint and are planned
again on reconnect. The world calendar and elapsed-time feed bins keep their
own dates and rates. Market promises already live when the pause begins have
their deadlines extended by its duration. Paused time does not count toward
the rental fee.

An unclean restart changes the stream epoch. Followers discard their old
event cursor and fetch a new snapshot. A clean stop keeps the epoch, so a
retained cursor can resume.
<!-- /mode -->
