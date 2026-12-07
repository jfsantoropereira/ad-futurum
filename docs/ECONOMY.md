# Economy engine

How the rules of MARKET.md are built. MARKET.md is the whole specification of
what the economy does; this file is the contract between the parts that
implement it. If the two disagree, MARKET.md wins and this file is wrong.
Anything not on that page does not get built.

Status: all five slices, the site grid and the 30% landing charge are built
in this tree; nothing is live. The sections follow the order they were built in.

## Words

- **Bank.** A deployed placement with a battery. Its stored energy is money.
- **Machine.** A thing of kind `machine`. Its battery is fuel, never money.
- **Generator.** A deployed thing with `solar_W` or `reactor_W`.
- **The exhibit.** Everything FOUNDER owns. It runs under the same physics and
  is metered, but it has no account and can make no trade.
- **Sol.** `floor(Mars Sol Date)` from shared/marstime.js, the same at both
  sites. Used only to file meter rows.

## Physics added in slice 1

1. **Transfer efficiency.** `ECON.transfer_efficiency = 0.9` in
   shared/constants.js, one figure. Energy entering any battery arrives at 0.9
   of what was sent: generation, a source charging a machine, a machine
   discharging into a bank and a grid delivery into a bank.
   The tenth is metered as loss. Nothing else is lossy that was not already.
2. **Idle draw.** A deployed machine with a computer draws `aux_W` while it
   has a program or a plan, waits and the gaps between plans included. Work
   segments already include it, and charging nets it against the charge. The
   waiting draw stops at 5% of the battery. A recorded pause draws nothing. A machine with neither a program nor a plan is asleep and draws
   nothing, at any charge; a command wakes it. Battery level stays
   closed-form.
3. **Where generation goes.** Per owner and site. If the owner has banks, all
   of the owner's generation is offered to them in proportion to their
   capacity, so they fill together and a lamp post's small battery does not
   take a bank's share and waste it. A bank absorbs
   up to its `charge_W`, stores 0.9 of what it absorbs up to its capacity, and
   the rest of its share is available to running fabricators and grid sales.
   With no bank, the owner's generators can serve its machines directly.
4. **Exhibit programs.** The Season 0 machines must not run flat under idle
   draw: tools/machines/check.mjs has to stay as good as before.

The logical scheduler gives the same result for the same inputs and logical
times when callers drain through a time before reading it. Committed work
and books survive a process kill and stored plans settle once. The live
scheduler stamps new plans when it runs them, subject to the observation
watermark and earlier jobs. See WORLD.md for pauses and the stream epoch.
Sums that must be independent of order are integer sums.

## The meter

One table, written in the same SQLite transaction as the world change that
caused it, so it can never disagree with the world after a crash.

```
econ_meter(site TEXT, owner_id TEXT, thing_id TEXT, sol INTEGER, kind TEXT,
           mJ INTEGER, ms INTEGER, PRIMARY KEY(site, thing_id, sol, kind, owner_id))
```

A row is a running total: adding to it is `mJ += x, ms += y`. `mJ` is integer
millijoules (round each contribution once, then only add integers). `ms` is
the time spent in that kind. `owner_id` is the owner at the time the energy
moved (it changes when a thing is sold or rented). A segment that crosses a
sol boundary is split by time.

| Kind | On | Meaning |
| --- | --- | --- |
| `drive` `dig` `dump` `grade` `sinter` `transfer` `actuate` `heat` | machine | Energy the battery gave to that work (including V3 joint actuation and survival heating). |
| `idle` | machine | Computer and radio while not working. |
| `charge_in` | machine | Energy that reached its battery. |
| `charge_loss` | machine | Sent to it and lost on the way (the tenth). |
| `generated` | generator | Gross output. |
| `stored` | bank | Reached the bank's battery from generation. |
| `store_loss` | bank | Absorbed from generation and lost. |
| `curtailed` | bank or generator | Generation nobody could take. |
| `direct` | bank or generator | Generation sent to machines, fabricators or the grid. |
| `discharged` | bank | Storage sent to machines, fabricators or the grid. |
| `discharge` | machine | Battery energy sent to a bank. |
| `deposit` `deposit_loss` | bank | Energy kept and lost from a machine's discharge. |
| `groundwork` | plot | Embodied energy assigned to soil tipped, grading or sintering. |
| `build` | fabricator | Energy used by a build. |
| `energy_delivery` | bank | Received energy purchased from a machine. |
| `grid_in` `grid_loss` `grid_sent` | receiving endpoint | Battery input, transfer loss, and sent energy for a grid delivery. |
| `grid_surplus` | bank or generator | Curtailed generation later sent over the grid. |

Identities, exact to the rounding of one row (checked by the audit):

- Per owner, site and sol: `generated + grid_surplus = stored + store_loss + curtailed + direct`.
- Per machine over any closed span: `battery_end - battery_start = charge_in - (drive + dig + dump + grade + sinter + transfer + actuate + heat + idle + discharge)`.
- Per charge: `charge_in + charge_loss = direct + discharged` taken for that machine, and `charge_in = 0.9 × (charge_in + charge_loss)`.
- Per site and sol: `direct + discharged = charge_in + charge_loss + build + grid_in + grid_loss`, and `discharge = deposit + deposit_loss`.
- Per bank over any closed span: `battery_end - battery_start = stored + deposit + grid_in - discharged`. Fabricator draws from the bank are included in `discharged`.

Recharges are also kept one by one, because the totals cannot say when or
where a machine charged:

```
econ_charges(seq INTEGER PRIMARY KEY, site, thing_id, owner_id, source_id,
             t0, t1, in_mJ, loss_mJ, direct_mJ, discharged_mJ)
```

The world passes each closed charge leg with the rows that hold it; legs that
follow on at one source read as one recharge. Individual recharges are kept
for ten sols and older ones roll into audit totals.

Machine rows are written when a plan closes. Source rows are written when the
source is settled: whenever a charge on it starts or ends, and by a job at
every sol boundary that is taken in strict time order with every other timed
job (like a claim's lapse), so replay gives the same rows. Reads never write:
everything not yet settled is computed in closed form and added to the answer,
each part under the sol it belongs to (a plan still open may have begun in an
earlier sol).

## Accounts

```
econ_titles(site TEXT, owner_id TEXT, mJ INTEGER, PRIMARY KEY(site, owner_id))
econ_ledger(seq INTEGER PRIMARY KEY, time INTEGER, site TEXT, kind TEXT,
            from_id TEXT, to_id TEXT, mJ INTEGER, ref TEXT)      append-only
```

`balance_mJ(owner, site, t) = bank_mJ(owner, site, t) + title_mJ(owner, site)`

The books are kept in whole millijoules, as the meter is: a bank's energy
enters them in mJ once, and titles, holds and ledger amounts are integer mJ.
`title_mJ` is the owner's net claim on energy in other owners' banks
(negative: others own that much of what is in yours). It starts at zero and
every ledger entry adds to one owner what it takes from another, so the titles
at a site always sum to zero and the accounts at a site sum exactly to the
energy in the players' banks. Joules in the API (`_J` fields) are the same
numbers rounded down for display, with exact `_mJ` fields where supplied.
Soil and linked power are invoiced as the increase in the cumulative amount
due in millijoules. Self-funding power receipts are backed by the arriving
bank energy and any excess cash held for the order. All power prices are
millijoules of money per joule the source sends.
Money is never stored as its own number that could drift from the batteries.

In slice 1 nothing writes a title: an account is the energy in your banks. The
ledger and the rule that an owner cannot draw their banks below what others
own in them arrive with `pay` in slice 2. FOUNDER has no account; legacy
`players.balance_J` is not read and is set to zero by the migration.

## Seams between the parts

- The world takes `meter(rows, charges, deliveries, bankMoves)` as an option
  to `makeWorld`. It calls it inside the turn's transaction with meter rows
  `[{site, owner_id, thing_id, sol, kind, mJ, ms}]`, closed charge legs,
  deliveries and any bank stock corrections from a recovered settlement.
  The callback acknowledges a nonempty `bankMoves` batch by returning `true`.
- The world exposes `bankEnergy(siteId, t)`: a `Map` of owner ID to joules in
  that owner's banks at `t`, closed form, no write; and `energyNow(siteId, t)`:
  every row not yet settled up to `t`, each under its own sol, for reads and
  for the audit.
- Economy code lives in `server/econ/` and its routes and MCP tools are
  registered from there with one call each from `server/api.js` and
  `server/mcp.js`, because another thread is changing those two files.

## Reads (public, on the read budget)

- A site's energy by sol: generated, stored, lost, curtailed, used by kind.
- One machine's energy by sol and by kind, and its recharges: when, where, how
  much it took and how much was lost.
- Accounts at a site, and one owner's account. On the wire these are
  "balances" (`site_balances`, `balance_get`): tool names may not say
  "account", which is the sign-in's word.

Each has an HTTP route and an MCP tool with the same handler, documented in
docs/API.md.

## Slice 2: landing and player control

Ships land on plots with every battery at 30%, players command their machines,
the exhibit is fenced off, three public reactors per site (machines only,
equal shares per owner), `discharge`, `pay` and `give`, the land rules
hardened. The findings behind this slice and the lead's rulings on them are in
council/2026-11-29/slice2-groundwork.md.

### Landing

- A login holds three ships (`SHIPS.max = 3`); every account, old and new, has
  all three from the migration on. Each has its own hold and destination.
- Landing happens once per window, when `now >= closes_at`, and only when the
  server runs with `ADF_LANDING=on`. Without the switch ships wait in transit.
  It is a job with a time, so the landed world is the same however the server
  was stepped or restarted, and running it again changes nothing. The time is
  the window's close when the switch was on before it; if the switch is turned
  on later, it is a time a minute after the server first starts with it,
  recorded once so every restart uses the same one. The server hands that time
  to the world at start-up (`landingAt`). The world holds work at or past
  that time until the job completes or one minute passes on the world clock
  since the later of the reservation and startup. A reservation behind
  committed work is moved to a recorded future time.
- A ship with nothing landable in its hold does not land, gets no plot, and
  stays one of the login's three for a later window.
- Each login's first ship with landable cargo goes before any second ship,
  and second ships go before thirds. Within each round, ships are taken in
  sign-up order (`players.rowid`, then ship number). Each
  takes the next free spot of its site from content/landing/{site}.json: the
  layouts' fleet spots that are clear of every exhibit placement, program and
  road and from which the public reactors can be reached. When the spots run
  out the rest wait in transit.
- A landed ship gives its owner: a plot, 120 m square, centred on the spot
  (`plot-<ship_id>`); the ship itself, as a placement of the seeded starship
  design (`land-<ship_id>-ship`); and one thing per piece of cargo
  (`land-<ship_id>-<n>`, n counting every piece in the hold from 1 in the
  order slot, design ID, piece; a piece left in the hold keeps its number).
  Everything is deployed and every battery is at 30% charge
  (`LANDING.charge_fraction`).
- The layout of a plot. The edge that faces the public reactors is the lane:
  the Starship in its middle, then banks, fabricators and bins along it, with
  a band behind them kept clear for machines, which stand in and beside it.
  The rest is a dense block for what nobody drives between (arrays, tanks,
  banks that did not fit the lane), 0.5 m apart, each keep-out inside the
  plot. Positions are on a 0.5 m grid and headings are multiples of 90
  degrees. Before a machine is landed, a way from its place to open ground
  outside the plot is found with the engine's own leg test on the spot's
  ground.
- A plot is a third limit beside mass and volume (80 Fold arrays today). The
  manifest runs the same layout and refuses a piece the plot cannot take with
  `plot_full`, so a player learns it before launch. A piece that still cannot
  land stays in the hold and is reported with why: no valid stats, `no_room`,
  `no_way_out` (a machine with no way off the plot) or `unreached` (something
  machines come to that none can reach). `ships_list` and `manifest_get` give
  these as `kept` (each with `reason` and a plain `why`) and `unreached`, and
  `transit { reason, why }` for a loaded ship that did not land
  (`no_free_spot`, `nothing_landable`). Before the close `ships_list` shows
  each ship's `landing_plot`: the spot it would take if the window closed now,
  which can move until then.
- A plan already recorded is never made again: deploy landing changes between
  windows.
- Ships of suspended accounts do not land.
- Every landed design is pinned and readable by ID by anyone.

The landing code works out the plan and hands it to the world. The world
skips ships whose plots it already holds and reports refused ships separately.
For accepted ships, plots, cargo and the records written by `record` commit
together. On retry the window record is rebuilt from the ships that landed.

```
world.landShips({ time, record, landings: [{ ship_id, site, owner: {id, name},
  rect: [x0, z0, x1, z1],
  things: [{ id, design_id, pos: [x, z], heading }] }] })
  -> { landed: [ship_id], skipped: [ship_id], refused?: [{ ship_id, reason }] }
```

### Owners that are not players

- **FOUNDER** owns the exhibit. Every FOUNDER area is closed to other owners'
  machines, and FOUNDER works only inside its areas. Its things never change
  owner, it has no account, and it can neither pay nor be paid.
- **PUBLIC** is a reserved player row, like FOUNDER, that owns the three public
  reactors of each site and nothing else. Same restrictions.
- The fleet fields stop being FOUNDER areas: they are open ground that plots
  are registered on.

### Player control

The server runs in `open` mode. Changes to it, all server protections like the
existing budgets and not market rules:

- Reads keep the founder-mode limits (a stream names a region of at most
  1,024 m).
- Work claims are off: land is plots. The claim tools and routes are not
  offered.
- A machine may cross another owner's open parcel. A machine on foreign
  ground can always drive out to a lawful destination. Stopping in a foreign
  plot requires a rental or an authorised visit to a port.
- Planning weight is the owner's plots at the site; an owner with none plans
  nothing there. At most 16 machines per landed ship carry a program at once
  (`program_limit`). Every command, program change, payment and gift is charged
  to the owner's planning pool and refused `throttled` when it is overdrawn.
- An owner with no plot may still give a machine one budgeted move out
  of a parcel where it may not stand (after buying it, or when a plot it stood
  on changes hands).

### Changing owner

`world.setOwner(id, owner, time)` is the only way a thing changes owner. It
settles the thing first (its plan closes at `time`, bites that had landed
stay, its program is cleared, the meter is written under the old owner), then
moves it between scheduler queues, power rosters and the owner column in the
same transaction. It refuses FOUNDER's and PUBLIC's things. A plot changes
owner through `world.setParcelOwner(id, owner, time)`, which settles and
clears affected active plans and work, and stops any programs the former
owner's remaining plots no longer support. Machines stay in place and may
drive out. The market separately transfers the eligible things bundled with
the plot.

Anything the economy does to the world and its own tables together (a gift
accepted, a payment) runs inside `world.atomic(fn)`, with
`world.chargePlanning(ownerId, siteId, time)` in the same transaction.
A market write that has no planning charge uses
`world.checkMarketWrite(siteId, time)` before changing that site's inputs.

### Power between owners

- **Public reactors.** Three per site at the positions in
  content/landing/{site}.json, the stock reactor design, owned by PUBLIC. They
  charge machines of any owner and nothing else. A round's output is split
  equally between the owners with a machine asking, then equally between that
  owner's machines; a share a machine cannot take goes back to the others.
- **`discharge`.** A program step and command, `{kind: "discharge", to: bank,
  to_fraction?}`: the machine stands in charge range of one of its own owner's
  banks and gives its battery down to `to_fraction` (default, and least, the
  sleep floor). The bank gains 0.9 of what the machine gives, up to its
  capacity and its `charge_W`. A matching power buy order also permits
  discharge into a foreign bank while preserving charge for egress.
- **What others own in your banks.** The world takes `owed(ownerId, siteId)`
  as an option: the joules of that owner's bank energy that belong to others
  (`max(0, -title_J)`), default 0. An owner's machines are never granted
  storage that would take the owner's banks, together, below it.

### Pay and give

- `pay {to, site, J}` moves title. It requires `spendable_J(payer) >= J`,
  `J >= 1 MJ`, and two different players with plots at the site. One
  ledger row records the payment and titles still sum to zero.
- `give {thing | plot, to}` is an offer the recipient accepts or lets lapse
  after seven sols. Accepting a plot gift transfers the same eligible contents
  as a sale. A gifted bank carries its energy and creates no new title.
  The gift is refused if the giver could no longer cover their promises.
- Title can be spent or redeemed over the site grid.

## Slice 3: the market

Everything here is built from what slices 1 and 2 already have: titles and the
ledger, `setOwner` and `setParcelOwner`, `world.atomic`. No new kind of money
and no new kind of owner.

### Holds

`econ_holds(id, site, owner_id, mJ, ref)`: joules of an owner's balance set
aside for a promise. `available_J = balance_J - held_J`. The server enforces `spendable_J`,
which also accounts for storage already granted, unpaid deposits and socket
income that could disappear if an open leg is shortened. A hold is released or paid out
by the thing that made it, in the same transaction, never by time alone.

### One thing, one promise

A thing or a plot can be under at most one of: an open sell offer, an open
gift, a rental, a pledge. While rented or pledged it cannot be offered, given,
rented out or pledged by anyone. FOUNDER's and PUBLIC's things never.
Exclusivity is only for promises that give the thing away. A socket price,
buy orders for power, sell offers of power, grid links and soil orders on a
bank, bin or fabricator draw on the same battery, port and holds, and may
stand together and beside a sale offer, rental or pledge of the thing. What
stops over-promising is physics: the bank's `charge_W`, what it holds, and the
owed floor. An ownership change settles any arrivals already made, closes the
old owner's orders and sockets, and releases their holds. Pulling title you
are owed is a right and uses none of the 16 postings per landed ship.

### Offers

- **Sell.** `{thing | plot, price_J, expires}` (at most 7 sols). The thing
  stays in use until it sells; its state is public and the buyer takes it as
  it stands, where it stands. A machine sells by itself. A placement sells only
  with its plot. A plot sale, gift or foreclosure includes eligible things
  of the owner standing on it at transfer and the energy in their banks.
  Rented or pledged placements block it (`placement_promised`). Machines
  with a sale, gift, rental or pledge stay with their existing owners.
- **Buy.** `{design_id, price_J, expires}` with `price_J` held. Any owner of a
  thing of that design may take it by naming the thing (machines only).
- **Take.** One `world.atomic`: the price moves by a ledger row, the things and
  the plot change owner, the offer closes. A taker names the offer; there is no
  matching. Buyer and seller differ and both hold a plot at the site, except
  that a plot may be bought by a player with none there if they can pay.
- Asset offers show a **recommended price** based on design make-energy
  (`cost_J`) or `embodied_mJ` for built things. A plot's recommendation
  sums its eligible things and metered groundwork. Prices are unrestricted.
- There are 16 posting slots and eight link or redemption slots per plot
  owned at that site. The tape and offers are public. The reference and
  ten-sol design median exclude marked round trips. The literal latest trade
  is also returned when it differs.

### Rent

Rent is a change of owner with a date on it. The economy keeps who the lessor
is; the world sees the renter as the owner for the term, so the renter
commands it, works their own land with it, powers it, pays its planning and
is metered for it, with no second idea of "operator" anywhere.

- The lessor posts `{thing, price_J_per_sol, max_sols, deposit_J}`. A renter
  takes it for `sols` (a whole number): `price x sols + deposit` is held from
  the renter, and `setOwner` moves the thing.
- At the end, or when the renter returns it early, in one transaction: the
  lessor is paid for the time used, rounded down to one millijoule and
  excluding recorded pauses. The thing goes back by `setOwner` and the
  unused hold is released. A machine forfeits its deposit if it is outside
  the lessor's plots. A bank forfeits its deposit if it still contains any
  of the renter's energy. Other placements return their deposit.
- Bank rentals move stored energy with the bank. Title entries keep both
  balances unchanged by that move in integer millijoules. A renter keeps
  title to what they stored and can redeem it over the grid.
- A rented machine may park on its lessor's land. A renter's machines may
  enter the lessor's plot to use a rented bank or unload into a rented
  fabricator. These visits convey no terrain work rights. A rented fabricator
  can build machines for the renter where it stands.
- The public row of a rented thing says who the lessor is and when it returns.

### Loans

- A borrower posts `{pledge: thing | plot, J, repay_J, due}`. A lender takes
  it: `J` moves to the borrower by a ledger row and the pledge is marked.
  The borrower keeps using it.
- Repaying `repay_J` at any time up to `due` clears the pledge. At `due`
  unpaid, the pledge becomes the lender's. Plot foreclosure uses the same
  bundle rules as a sale. Nothing else is owed: no balance goes negative. If the
  energy in a pledged bank is already spoken for (the borrower owes it or has
  it on hold), the borrower keeps title to just enough of it to cover those
  promises, and the lender's bank holds it for them.

### Sockets, and drawing what you are owed

- A bank's owner may open it as a socket: `{bank, price}` in millijoules of
  title per joule the bank gives. Other owners' machines may then charge
  there. The buyer pays for what the source sends, rounded down to one
  millijoule, by a ledger row written with the charge's meter rows. The 0.9
  rule applies to what reaches the machine.
- Creditors redeem title from debtor banks through the site grid.
- The owner's own machines are served first in every round; the rest is
  shared between visiting owners as at a public reactor.
- A visiting machine may enter the bank owner's plot to stand in charge range
  for the charge, and may always drive out. It gains no other right there.

### Deadlines

Offers, gifts, rentals and loans end at stated times. Ends that change the
world (a rental's return, a pledge taken) are jobs in the world's strict time
order, so the result does not depend on how the server was stepped or
restarted. Expiring buy offers and soil or power orders release their
holds through timed jobs. An expired gift or unheld sell offer is no longer
takeable. A recorded outage extends offers and promises that were live at
the start of the pause. A dated job that fails rolls
back and is deferred: it is retried after 250 ms, doubling to a minute, the
audit reports `deadline_deferred` until it clears, and every later job fires
at its own time. No job of one owner can hold up another's.

### When the books refuse a write

If the meter refuses the same settlement four times, the things directly
involved (a leg's machine and its source or bank; the two ends of a transfer)
are held at their last committed state: `stopped`, reason `books_error`, out of
the scheduler and out of power and soil service, with any hold on the economy
side left in place. The refused rows are logged once, the audit names each
held thing as needing a person, and every other job at the site goes on. A
restart tries a held settlement once more. Nothing the meter refused is ever
written. A change of owner is title, not physics: a rental's return, a
foreclosure, a sale or a gift goes through for a held thing, which stays held
under its new owner. A successful retry meters the saved settlement under its
original owners, corrects the stock recorded as moving with title, and
releases the things to their current owners.

### Seams added to the world

```
makeWorld options:
  timers: { next(skip) -> {time, id, continuation?} | null, fire(id, time, due, deadline) }
      The economy's dated jobs. The world calls fire in a turn's transaction
      with the attempt time, original due time and elapsed-time cutoff. It
      asks next again, passing deferred jobs as skip. world.wake() signals
      that the earliest deadline may have changed.
  socket(ownerId, source, time) -> null | { budget_J, tag }
      May this owner's machines charge at this foreign source now, and how many
      joules of the source's output can they pay for? null: no. The world
      grants no more than budget_J per leg, copies `tag` onto the leg, and
      passes it back with the leg's charge record to meter(rows, charges), where
      the economy writes the payment. Own sources and PUBLIC reactors do not
      ask. An open leg reserves its whole grant. Socket changes settle the
      affected legs at their recorded terms through the change time.
  energyDelivery(giverOwnerId, bank, time, orderId?) -> null | order quote
      A foreign machine may discharge under a matching power buy order,
      subject to its remaining volume and the drive-out reserve.
  lessor(thingId) -> ownerId | null
      The lessor of a rented thing, for the rights of entry under "Rent".
```

A foreign machine with a non-null `socket` answer may target and stand in
charge range of that source inside its owner's parcel for a `charge` step.

## Slice 4: materials

The only bulk the engine moves today is soil (dust and regolith by volume), so
that is what this slice trades. Water, oxygen and methane wait for plants that
make them.

### Cost travels with soil

- Every machine keeps `pending_mJ`: the metered energy its battery has given
  since it last delivered soil that is not yet assigned to anything (digging,
  driving out and back, idle draw). Grading and sintering assign their own
  draw straight to the ground they work.
- Every hopper, on a machine or a placement, keeps `soil_mJ`: the energy
  embodied in the soil it holds.
- A dig puts soil in the machine's hopper at no cost of its own: the energy is
  in `pending_mJ`. When soil leaves a machine into another hopper (`transfer`),
  it takes the giver's whole `pending_mJ` and the matching share of its
  `soil_mJ` with it, so the empty trip back is paid by the next load. Soil
  mixes at the average; taking some out takes the average.
- Soil tipped on the ground leaves the books: the ground is not stock. Its
  energy is filed on the meter as `groundwork` for the parcel it lands on,
  as is the energy of `grade` and `sinter`, so a plot's recommended price is
  its things plus the work done on its ground.
- A machine that changes owner or is settled with soil aboard keeps its
  numbers. Integer millijoules, as on the meter; totals are conserved exactly
  through every merge and split.

### Delivery orders

Soil is sold by delivering it, because nothing can take soil back out of a
bin. One promise, on the buy side:

- A bin's owner posts `{bin, soil: regolith | dust | any, m3, price_J_per_m3,
  expires}` with `m3 x price` held.
- Any other owner's machine may then enter the plot, stand in transfer range
  of that bin and `transfer` into it. For each transfer the seller is paid for
  the volume that arrived, from the hold, by a ledger row written with the
  world change. What does not fit the order's remaining volume or the bin is
  refused before the soil moves.
  The order a transfer was planned against is the order it must arrive
  under: if that order has been replaced by the time the soil lands, nothing
  moves. Each payment is the increase in the order's cumulative price, rounded
  up to a whole millijoule.
- The order closes when filled, cancelled or expired, and the rest of the hold
  is released. Hauling for someone is the same thing: the hauler is paid on
  arrival for soil the buyer wanted there.
- The tape shows each delivery with its price and its embodied cost per cubic
  metre. The soil recommendation is the volume-weighted embodied cost of the
  requested soil already delivered at that site.

Seam: `delivery(giverOwnerId, bin, time, orderId?, soil?) -> null | { m3, expires, tag }` as an option
of makeWorld, and a third argument to the meter callback,
`meter(rows, charges, deliveries)`, with
`{site, time, giver_id, giver_owner, bin_id, bin_owner, soil: [dust, regolith], cost_mJ, tag}`
for every cross-owner transfer.

## Slice 5: the fabricator

- A new functional part, `fabricator`, in the design format: a box with a
  rated power from its volume (`FABRICATOR.w_per_m3` in shared/materials.js).
  A deployed placement with a fabricator, a hopper, a computer and a dish is a
  fabricator. Like every design it is made on Earth and landed, or built by
  another fabricator.
- `build {design_id}` (command or program step): any published design, or one
  of the owner's own. It needs the design's mass in soil in the fabricator's
  hopper, which it uses up, and the design's make-energy (`cost_J`), at up to
  its rated power. It takes the owner's live generation first (what the banks
  would have spilled, then the rest), which touches no account, and only the
  shortfall from the owner's banks, sharing rounds with the owner's charging
  machines and never below what others own. No 0.9: it
  is a load, not a battery. Nothing else is needed: colonists bring Earth's
  knowledge, and ore yields per material come later.
- When the energy is in, the thing appears beside the fabricator on the same
  plot, deployed, owned by the fabricator's owner, its battery empty. A
  machine built beside a rented fabricator can drive out under ordinary
  egress. Building a placement there returns `placement_on_rented_plot`.
  If there is no clear ground for the output the job waits (`no_room`). A job can be cancelled;
  energy drawn is lost and the soil stays used in proportion.
- Meter kind `build` on the fabricator. The new thing records
  `embodied_mJ = energy drawn + the soil's embodied energy`, and that, not the
  design's estimate, is its recommended price from then on.
- A battery bank therefore costs about 270 times what it holds, in energy that
  must pass through its builder's banks or come straight from its generators.

## The site grid (agreed 2026-11-30)

The owner's assumption: at one site every player's generators, banks and
fabricators are interconnected. No cable is built or drawn. It replaces the
need to carry energy between owners in a machine's battery.

- On the grid: every deployed generator, bank and fabricator of every player
  at the site. Not on it: machines (they plug in at a bank or a reactor),
  FOUNDER's exhibit, the PUBLIC reactors. There is no grid
  between sites. One switch, `ADF_GRID`, on unless set to `off`; the exhibit and
  the public reactors are never on the grid, and the wire loses nothing.
- Physics is unchanged otherwise. Energy entering any battery arrives at 0.9.
  A bank's `charge_W` limits what it takes or gives in a round. An owner's
  generation serves that owner's fabricators and banks first, free.
- **Power offers**, post and take, no automatic price. Sell:
  `{source: surplus | bank, price_mJ_per_J, J?, expires}`. Buy:
  `{into: bank | fabricator, price_mJ_per_J, J, expires}`. Into a bank at up
  to 900 mJ per joule given, nothing is held: 0.9 J arrives per joule, the
  buyer's balance can only rise, and the seller is paid in title to energy
  that is now in the buyer's bank. Above 900 only the excess is held. Into a
  fabricator, where the energy is used up, the whole price is held.
  A taker links one of its own ends to the other side's offer, up to a
  quantity; the flow runs every round within both ends' limits until filled,
  cancelled, expired or unpaid. Both orders price the joules the source
  sends. A buy order into a bank measures its quantity at arrival, and
  arriving machines and links fill it from the same hold. The 60-second
  grid rounds settle in bounded batches. Between batches, market writes at
  that site wait. The other site may continue when its own earlier jobs
  permit it. Each batch updates stock, titles, the meter and pending invoices
  atomically. A link's pending invoice is written to the ledger after an hour,
  at a sol change, or when the link closes. Delivery receipts older than ten
  sols are rolled up after a clean audit, with the underlying ledger retained.
  Surplus generation sold this way never enters the seller's account first.
- **Title is redeemable over the grid**: an owner who is owed energy pulls it
  from the debtor's banks into its own bank or fabricator at par, up to what
  is owed. Title is netted across the whole site: a redemption from a debtor
  who owes the caller nothing on balance is refused `nothing_owed`, with
  `caller_title_J`, `debtor_title_J`, `owed_J` and `requested_J`.
- Every link reports which end its quantity is measured at: `limit_side`
  (`sent` for sells and redemptions, `received` for buys), `limit_sent_J`,
  `limit_received_J` and `transfer_efficiency` (0.9 into a bank, 1 into a
  fabricator). `credit_mJ_per_J: 900` is the same 0.9. Machines buy at priced sockets and can discharge into a bank
  under a power buy order.
- No loop gains energy or money: every pass through a battery loses a tenth.
- **Landing charge**: `LANDING.charge_fraction` is 0.3. Every battery lands at
  30%, machines included.

## Later

Realistic ore yields per material; plants that make water, oxygen and methane;
real cables with loss by distance; an automatic site price for power; wear; a machine's own solar panel charging it; overflow between an
owner's banks; idle draw on placements with computers.
