# Slice 2 groundwork: landing, player control, public reactors, pay and give

Read-only research by Claude Opus 5.5, 2026-11-29, against baseline `b9936b6`.
Line references are to that commit. Lead's rulings on its proposals are at the
end.

Live state, from `adf-20261129T1700Z.db`: window closes 2026-12-10T01:21:13Z.
Six players (FOUNDER plus five). Five ships, all at Jezero, all holds empty.
Three legacy accounts (bia, test, Prime) have `balance_J = 1e13` and
`created_at = NULL`. Things: FOUNDER only (41 + 811 at Jezero, 39 + 558 at
Korolev). `world_parcels` has no rows.

## 1. What exists and what is missing

### (a) Landing

- Hold: `ship_cargo(ship_id, design_id, slot, qty)` (`account-store.js:54-58`),
  a count per design and slot, no per-piece identity.
- `ships.number` has `CHECK (number BETWEEN 1 AND ${SHIPS.max})`, `SHIPS.max = 2`
  (`account-store.js:14, 48`), part of a STRICT table's DDL. Ship 1 is made at
  sign-up (`:147`); ship 2 only by linking a sign-in provider (`:241-258`),
  and providers are off on live. Three ships needs a rebuild of `ships`
  (`ship_cargo` has a foreign key into it) and a grant rule.
- At window close only `changeManifest` reacts, refusing `window_closed`
  (`game.js:186`, `storage.js:237-239`). The window is written once, at the
  first open of the database (`storage.js:155-156`). Nothing makes plots or
  things.
- Pieces that exist: `land.grant` makes a plot, capped at `dev_plots: 2`
  (`world.js:1553-1563`, `world-land.js:293-299`); `place` makes a deployed
  thing with a full battery (`world.js:1922-1941`); `newThing`
  (`world.js:109-117`); `ships(owner)` counts plots (`world.js:196-200`) and
  feeds the claim limit and planning weight. A design's `kind` decides the
  thing: `structure` is a placement, `vehicle` or `machine` a machine
  (`shared/design.js:331`).
- Where plots can go: each layout has `landing.fleet_spots`, 100 per site, at
  least 200 m apart (room for 120 m plus the 8 m gap). All 100 at both sites
  sit inside closed FOUNDER areas (`fleet-field-*`, `landing_zone`,
  `closed:true`): `Land.problem` refuses them with `founder_area`
  (`world-land.js:275`), and a machine could leave but never return
  (`world-land.js:230-251`, `world-actions.js:370`). The fleet-field areas are
  not part of the terrain layout (`tools/mars/layout.mjs:179, 213`), so opening
  or removing them does not change the terrain version.

  | | Jezero | Korolev |
  |---|---|---|
  | Spots crossed by a FOUNDER program | 12 | 11 |
  | Spots holding a FOUNDER `landing-pad` placement | 7 | 1 |
  | Spots touching `fleet-road` | 1 | 1 |
  | Spots clear of all FOUNDER placements and programs | 79 | 82 |

  Ground sampled on a 4 m grid (good: under 5% over 30% slope, under 15% rock
  or ice-cemented, no ice): Jezero 97/100 good, Korolev 85/100. Spots are
  0.75–2.4 km (Jezero) and 0.19–3.9 km (Korolev) from the landing-zone gate,
  2.2–5.4 km from the plaza. One action travels at most 4,096 m
  (`world-actions.js:13, 368`). Korolev's landing-zone road cannot be driven
  (lz-spine at 15.1 in 100, per PLAN.md).
- How a cargo item becomes a thing: expand each row into `qty` things in the
  order (ship sign-up order, slot, design_id, n); stable IDs such as
  `land-<ship_id>-<n>` so a repeated landing is a no-op; kind from
  `design.kind`; everything `deployed: true` (a stowed placement could never
  deploy: `deploy` needs a computer and a link, `world.js:1379-1382`);
  `battery_Wh` at capacity; positions inside the plot clear of each other's
  keep-out (`structure_radius_m`) and of the ship. Items whose design has no
  valid stats make `model()` throw `invalid_design` and abort the whole batch
  (`world.js:1408`): leave them in the hold and report them. Pallet decks are
  not things. Pin every landed design in `world_designs` and make it readable
  by ID to everyone: `store.design()` returns a draft only to its owner
  (`storage.js:340-345`).
- Missing: a landings table (`ship_id → plot_id, time`), sign-up order (use
  `players.rowid`: legacy `created_at` is NULL), an overflow queue ("in
  transit"), the third ship, any landing code.

### (b) Player command (open mode)

- `ADF_WORLD=open` enables commands and programs (`world-mode.js:16-25, 40`;
  `world-api.js:113-131`). Founder-mode holds release in open mode
  (`world.js:566-576`).
- Open mode also loosens reads: streams need no region and may be 2,048 m
  (`world.js:1795-1801`, `world-api.js:85`), larger `STREAM` limits
  (`world-stream.js:14, 17`), and it offers claims (`world-mode.js:40`).
- Exhibit: FOUNDER power serves only FOUNDER (`world-power.js:96, 124`).
  Missing: the fence between the exhibit and players (section 2, items 5, 6).

### (c) Public reactors

None. `charge` refuses foreign sources (`world-power.js:124`); `shares` drops
foreign receivers (`:96`) and splits per machine, not per owner (`:108-114`).
Missing: an owner row for the reactors (`things.owner_id` is a foreign key to
`players`), three `reactor-unit.json` placements per site outside every closed
area and reachable from the spots, a per-owner split.

### (d) `discharge`

Absent: no step kind in `shared/sim/program.js`, no `planAction` case
(`world-actions.js:467-481`), no meter kind.

### (e) `pay` and `give`

Absent. `charge` has no idea of title (`world-power.js:120-157`).

### (f) Land safety: the 26 Nov findings and their status

| Finding | Status in b9936b6 |
|---|---|
| Walling a rival's plot in with four claims | Fixed for flat ground (`world-land.js:34, 278`; `world-reach.js:218-243`). |
| A visitor trapped inside a plot | Fixed (`world-land.js:244-251`, `world-reach.js:190`). |
| A machine parked during a cut gets dug under | Fixed: `protectedIn` (`world-actions.js:94-131`), `pendingAt` (`:375`). |
| Claims straddling roads | Not fixed: `road()` tests 17 points per segment (`world.js:1476-1484`); 5 segments at Jezero and 2 at Korolev can be straddled. |
| The passage check ignores slopes | Not fixed (`world-reach.js:4-6`). |
| Digging downhill strands the digger | Fixed. |
| Claim lapse not deterministic | Fixed (`world.js:770-778`). |
| Planning units do not bound CPU | Partly: 6 ms turn, but live logged 22–48 ms steps for FOUNDER alone. |
| A synchronous commit stalls the loop | Partly: checkpoints in a worker; commits can wait 20–140 ms. |
| 10,000 diggers swamp the scheduler | Not fixed (`world-sched.js:44-47`); no cap on machines. |
| Holding 2 ha of claims per account; a token cut keeps a claim | Not fixed. |

## 2. How a hostile or careless player could hurt others, ranked

1. Cheap accounts use up every plot: about 80 clear spots per site; one
   address may open 300 accounts an hour (`limits.js:45`), three ships each.
   Rule: a ship with no landable cargo gets no plot; spots go out in sign-up
   order while they last, the rest wait in transit; store the sign-up address
   group so plots per group can be capped later.
2. Total planning load: `weight = max(1, ships)` (`world-sched.js:76`) gives an
   owner with no plot a full 60 units/s; 160 plots × 60 is about a whole core;
   no machine cap (a ship holds 240 pieces). Rules: planning weight = plots at
   the site and 0 plots does not plan; at most K machines with a program per
   landed ship (say 16); scale `owner_rate` so rate × ships stays under the
   scheduler's capacity.
3. Commands outside any budget: `changeProgram` settles and writes
   synchronously (`world.js:1374-1400`). Rule: charge every command,
   `program_set`, `pay` and `give` to the owner's planning pool; refuse
   `throttled` when overdrawn.
4. Public reactor shares and write load: a charge is a segment of at most 10 s
   (`world-power.js:6, 139-156`), so every charging machine writes an event
   every 10 s. Rules: count an owner only while one of its machines asks for at
   least 1 kW; a charge segment runs until the target or a roster change.
5. Parking stalls the exhibit: FOUNDER areas are open to drive
   (`world-land.js:15`) and a standing machine is protected
   (`world-actions.js:94-131`); FOUNDER leases on open ground block players
   (`:37-39, 395-399`). Rule: every FOUNDER area is closed to other owners and
   FOUNDER works only inside its areas; plots never go on spots FOUNDER
   programs use.
6. Parking inside an opened plot: the visitor is then protected from the
   owner's cuts and closing never removes it. Rule: a machine may cross another
   owner's open parcel but not end a plan or stand in it.
7. Claims: road straddle, slopes ignored, sybil hectares, token cuts, a
   synchronous passage check (worst 388 ms). Rule: `claims_per_ship: 0` and
   remove the claim tools.
8. Read load in open mode. Rule: keep the founder read limits (region
   required, at most 1,024 m, `FOUNDER_STREAM`).
9. Unwanted gifts (240 things, bad programs, a bank that leaves the recipient
   owing title). Rule: `give` is an offer the recipient accepts; only owners
   with a plot at the site can receive.
10. Ledger and meter growth. Rules: a payment of at least 1 MJ, counted as a
    world write; no meter rows for placements that move no energy.
11. Retained events: each machine keeps its last 4 (`world.js:26`). Closed by
    the cap in item 2.
12. Driving distance at Korolev (3.9 km against a 4,096 m action). Rule: place
    the public reactors where every spot in use reaches them by a route check;
    the landing tool rejects spots that cannot.

## 3. What assumes one owner for life

- `things.owner_id` plus `owner:{id,name}` in every thing's JSON
  (`world.js:92`; `world-store.js:4,8`); `db.ownerMachines` queries the column.
- Scheduler: a machine that changes owner while it has a job is pushed to the
  new owner's queue and never removed from the old one (`world.js:401-404`);
  `thing.tag` carries the old owner's pool.
- Plans in flight: bites planned under the old owner's `mayWork` land later
  (`world.js:331`); charge segments name a source checked against the old
  owner; `protectedIn` and `transfer` compare owners
  (`world-actions.js:106, 430`); leases block by owner (`:37-39`). Rule: give
  and sale settle the thing first, as `changeProgram` does.
- Land: `parcel.owner`, `byOwner`, `plots()`, `ships()`
  (`world-land.js:193-217`); the reach cache must be invalidated.
- Power roster per owner (`world.js:275-286`); `updateThing` already moves a
  thing between rosters (`:420-421`).
- Money: giving away a bank while others hold title in your banks could make
  the balance negative. Rule: a bank changes owner only if the giver stays at
  or above zero.
- Designs: only the owner can read a draft (`storage.js:340-345`).
- Season 0 reconcile overwrites by ID (`world.js:1423, 1430-1460`). Rule:
  exhibit things never change owner.
- Programs name the owner's thing IDs and fail with `no_receiver` or
  `no_charge` after a change. Acceptable.

## 4. Proposed tracks

Contracts fixed by the lead first: `world.landShips(plan)`,
`world.setOwner(id, owner)`, `makeWorld({ owed(owner, site) })`,
`store.ensurePublic()`, and the reactor positions.

- **W, world core** (`world.js`, `world-mode.js`, `world-api.js`,
  `world-land.js`, `world-reach.js`, `world-sched.js`, `world-actions.js`,
  `world-stream.js`, `docs/WORLD.md`): open mode with the founder read limits;
  claims off; the exhibit fence; no standing in foreign parcels; planning
  weight by plots; the per-ship program cap; commands charged to the pool; an
  exact road test; `setOwner`; the `landShips` hook (plots and things in one
  transaction); the `discharge` dispatch. Tests: land and modes additions,
  `world-owner.test.js` (owner change mid-plan, mid-charge, holding a lease; no
  duplicate job; restart), `world-hostile.test.js` (200 owners × K machines,
  CPU per turn, command flood throttled).
- **P, public power** (`world-power.js`, `shared/sim/program.js`,
  `season0.js`, site files `public_reactors`, `tools/machines/check.mjs`):
  three reactors per site; shares with a demand floor; charge segments not
  split at 10 s; `discharge` into the owner's bank at 0.9; the floor at what
  others own through `owed()`. Tests: shares, refusals, meter identities,
  restart.
- **L, landing** (new `server/landing.js`, `account-store.js`, storage for
  landings and design pinning, `game.js`, `server/index.js`, spot lists and
  the spot tool, docs): tests for order, empty ships, overflow, batteries
  full, kinds, stable IDs, repeat is a no-op, positions, invalid designs; the
  third ship and table rebuild; a rehearsal on a copy of a live backup.
- **E, pay and give** (new files under `server/econ/`): `owed()`, refusals,
  minimum 1 MJ, give as an accepted offer through `setOwner`, the bank rule.
  Tests: titles sum to zero, no balance negative under random streams, ledger
  and world change in one transaction.

Merge order: slice 1, W, P, L, E. Then the rehearsal on a fresh backup, the
council, the owner's go.

## 5. Where MARKET.md is hard given the code

- "A 120 m plot beside the base": the room is the fleet fields, about 80
  usable spots per site, inside closed FOUNDER areas; no "landing field" is
  named for the reactors.
- Three ships per login against a schema capped at 2.
- Rule 3, drawing owed energy from any battery: against WORLD.md rule 6, the
  payer's bank is on a closed plot, and the floor is per owner while charging
  decides per bank.
- A rented bank storing the renter's energy against `balance = energy in the
  owner's banks`.
- Landed draft designs are private today.
- A structure with both a battery and solar is not a bank in the engine
  (`world.js:280-285`).
- Full machine batteries can be discharged into banks, so opening money can
  exceed what the banks hold once they have room.

## Lead's rulings (2026-11-29)

- Plots go on the fleet-field spots that are clear of the exhibit, in sign-up
  order; the fleet-field areas are opened. More spots are laid out when these
  run short.
- An empty ship does not land and gets no plot. It stays one of the login's
  three and can be sent in a later window.
- Reactor shares stay per owner, as the owner agreed: per ship does not close
  the many-accounts case either (ten accounts get ten times as much both
  ways). That case belongs to sign-in.
- Work claims are off in V0: land is plots only.
- Slice 2 lets title be spent; drawing it from another owner's bank arrives
  with sockets in slice 3, with the right to enter for it.
- `give` needs the recipient's acceptance.
- "Your banks" becomes "the banks you operate" when rent arrives.
- The machine cap per landed ship and commands charged to the planning pool
  are server limits, like the existing budgets, not market rules.
