# Ad Futurum: the Mars market (council design, opus)

The short version: the server keeps three ledgers, one for **energy** (the meter), one for **goods** (lots and things), and one for **money** (joules in accounts). It also enforces one kind of promise: an escrowed limit order. Everything else is left to players.

## 1. Principles as rules

| Rule | What the server does |
| --- | --- |
| Property | Every thing, lot of material, parcel and stored joule has exactly one owner. The server never moves it without that owner's signed order. |
| Voluntary exchange | Trades happen only when two standing orders cross. The server has no prices of its own. |
| No price setting | The server shows embodied cost next to price as information. It is never a floor, a cap or a reference for matching. |
| No subsidy | No starting balance, no grants, no bailouts. The founder is an ordinary account. |
| Enforcement only | The server enforces only promises it can check from its own state: money in escrow, goods in escrow, time, place. If it can't verify a contract, the contract doesn't exist. |
| You can always reach what you own | A machine may enter another owner's parcel by the shortest route to load or use its own property there. This is the one change to the land rule. |

**Left out on purpose:** fees and taxes, credit and negative balances, interest, short selling, margin, futures, shares, insurance, a central bank, circuit breakers, dispute resolution and reputation scores. Each needs the server to judge what it can't measure, or is a tax. Players may still deal off-book at their own risk.

## 2. Money

**What a joule in an account is.** It's a record that one joule was generated on Mars and put to use: stored in a battery or drawn straight by a running load. It is **not a claim on any battery.**

Why it can't be a claim: money has to move instantly between Jezero and Korolev, 4,200 km apart, but energy can't. A claim on stored energy can only be redeemed where the energy physically is. That gives one currency per battery bank, which can't be redeemed across sites without hauling, and makes a fragmented market. A certificate of generation is the only fungible, instant unit that is still energy. In aggregate it is honest: money supply equals energy captured on Mars, and every joule spent ends in a good or as heat, so money and the colony's embodied energy grow together.

**Physical energy is a separate good.** Stored joules stay in their batteries, belong to whoever owns the battery, and are traded like regolith (section 5).

| | Rule |
| --- | --- |
| Created | When energy from a generator is **captured**: it goes into storage or is drawn by a load. The generator's owner is credited. It is posted at a per-source checkpoint every Mars hour. |
| Not created | By curtailed generation (battery full, nothing drawing). It is metered as `curtail` and mints nothing. |
| Destroyed | Never. No sink. Supply grows with installed capacity, and prices float. |
| Moved | Only by settlement: escrow lock, trade, release. |
| Invariant | `Σ balance_J + Σ escrow_J = Σ minted_J = Σ captured generation (meter)`, checked at every checkpoint and on start. |
| Storage | Integer joules (SQLite INTEGER, read as BigInt). `players.balance_J` is REAL and stays unused. |

A dummy load that burns solar output to mint is not an exploit: it costs a generator and a load, like a digger would.

**Selling electricity under "own power only".** A stored joule is a lot at a source. A seller offers `electricity@source`. On a fill, the buyer gets an **entitlement** at that source. The buyer's machines may then charge there up to the entitlement, which is the one exception to own-power-only, and only for energy the buyer owns. The seller's own machines can draw only `stored − reserved`. Delivery is the existing `charge` segment. Power over a cable between neighbours comes later (slice 3).

## 3. Cost versus price

Every good carries `embodied = {earth_J, mars_J}`. The Mars part is what matters for Mars prices. Earth energy was never paid in Mars joules, and Earth goods cost nothing but a ship slot each window.

| Good | earth_J | mars_J |
| --- | --- | --- |
| Design unit landed from Earth | `cost_J + shipping_J` (computeDesign; 5 GJ/kg shipping dominates) | Energy other machines drew to move or unpack it |
| Regolith, ice (bulk) | 0 | Metered dig energy plus haul energy since the last delivery |
| Sintered slab / blocks | 0 | Input lot plus metered sinter energy (engine uses 3.6 MJ/kg) |
| Water, O₂, CH₄ | 0 | Input lots plus plant energy (**missing**: plants don't run as processes yet) |
| Electricity at a source | 0 | 1 J/J plus storage and charge losses |
| Thing made on Mars (print, later) | Σ inputs | Σ inputs plus printer energy |
| Parcel improvements | 0 | Grade and sinter energy spent on it |
| Hire / haul service | – | Not a good. The meter shows the job's energy afterwards |

Machine wear (amortised capital) is left out until a wear model exists.

**Display:** one line, price first, then cost: `ask 41 kJ/kg · cost 18 kJ/kg (Mars)`. The book ladder draws a single hairline at the instrument's volume-weighted Mars cost.

## 4. The meter

**What exists today:**
- Design `cost_J`, `shipping_J`, `landed_cost_J` and per-part `energy_J`.
- The machine model's `battery_Wh`, `charge_W`, `aux_W` (computer plus radio), drive `Wh_per_m` by grade and soil, dig `Wh_per_m3`, `scoop_W`, transfer and stacker lift energy, and the sinter draw.
- Charge segments carry `power: {source, generation_Wh, storage_Wh}`.
- `energyAt()` gives a source's battery in closed form.
- `finish()` in server/world.js emits `energy: {spent_J}` or `{drawn_J, generated_J, storage_J}` once per closed plan, but only inside the JSON of `site_events`.

**What is missing:**

| Gap | Fix |
| --- | --- |
| No per-kind breakdown (a plan's spend is one number) | One meter row per segment kind at plan close, from the same `finish()` |
| Generation and curtailment not recorded anywhere | An hourly checkpoint job per source (scheduled like claim lapse, so replay gives the same result) computes gross, captured, sent and curtailed |
| `aux_W` drawn only while driving or digging; waiting and idle machines draw 0 | Draw `aux_W` in `wait`, `waiting`, `idle` and `charge` too. This changes plans: re-run tools/machines/check.mjs |
| Survival heating at night | Needs a thermal part. Meter kind `heat` is reserved |
| Charging is lossless | `charge_efficiency` constant (start at 0.92); the difference is metered as `loss` |
| Solar is clear-sky only | Dust optical depth per site, later (DESIGN says storms move prices) |
| Generation pooled per owner (half at the generator, half shared across banks) | Fine for minting as long as it sums to 1.0. Add a test that it does |
| Bulk material has no owner or energy (hopper is `[dust_m3, regolith_m3]`, heaps are ground) | Lots (below) |
| Plants consume feed but produce nothing | Plant processes, slice 3 |

**Tables (append-only, integer J):**

```
energy_meter(seq, site, t0, t1, owner_id, thing_id, kind, J, lot_id, event_seq)
  kind ∈ gen | captured | curtail | store_loss | charge_in | charge_loss |
         drive | drive_loaded | dig | grade | dump | transfer | sinter | aux | heat | plant
energy_sol(owner_id, site, sol, kind, J)            -- rollup for cheap reads
lots(id, site, owner_id, material, kg, earth_J, mars_J, place_json, reserved_kg, collect_by)
  place: {kind: hopper|heap|tank|bin|source, thing_id?, x, z}
lot_moves(seq, time, from_lot, to_lot, kg, J)
money_log(seq, time, owner_id, kind: mint|lock|release|trade, delta_J, ref)
accounts(owner_id, balance_J, escrow_J)              -- a cache of Σ money_log
```

**How a good accumulates energy.**
- Each machine keeps `carried_J`: energy drawn since its last delivery.
- A `dig` adds soil to the machine's hopper lot. A `dump` or `transfer` moves the soil to the receiving lot and takes `carried_J` with it, pro rata by mass. That way a haul loop's empty return trip lands on the next load.
- Lots mix at a weighted average J/kg, and removals take the average.
- A machine that delivers nothing within a sol writes `carried_J` to its owner's overhead.
- Sinter and grade energy go to the parcel.

**Second invariant:** `Σ drawn = Σ lot and parcel increments + Σ overhead`, per owner per sol.

**Per machine, per sol, for the owner:**
- energy drawn by kind
- recharge energy and source
- time charging
- `J per m³` and `J per kg delivered`

This is the "how much robots need to recharge" view.

## 5. Exchange: one mechanism

**Escrowed limit orders, one book per instrument, price then time priority.**

| Instrument | Unit | Asks name |
| --- | --- | --- |
| `thing:<id>` (machine, placement, parcel) | 1 | The thing |
| `<material>@<site>` (regolith, ice, water, O₂, CH₄, slab blocks) | kg | A lot of the seller's at that site |
| `electricity@<site>` | MJ | A source of the seller's |

- **Order:** `{instrument, side, qty, price_J (integer per unit), lot|thing?, expires_in_s?, collect_by?}`. `expires_in_s: 0` means fill now or cancel. There are no market orders: a limit at a far price does the same job.
- **Escrow at placement:**
  - A bid locks `qty × price` joules.
  - An ask reserves the lot's kilograms or the source's joules, or marks the thing offered.
  - Nothing can be promised twice.
  - An offered machine keeps working until it sells.
- **Matching:**
  - On arrival, an order matches the best opposite order, earliest first, at the **resting order's price**.
  - The remainder rests.
  - Self-crossing cancels your own resting order.
- **Settlement:** one SQLite transaction moves the money, the title and the reservation, and writes the trade, the money log and `cost_at_trade`. It is all or nothing, crash included.
- **Delivery:** physical.
  - **Things:** the program stops at the trade time, and the battery and hopper contents go with the thing.
  - **Lots:** they stay in place. The buyer's machines may reach them and `load` from them on the seller's land until `collect_by` (an ask term, default 7 sols). Anything left after that goes back to the seller, as the buyer agreed.
  - **Electricity:** an entitlement at the source.
- **Default:** impossible on the spot because both sides are escrowed. Cancel releases the escrow. Expiry releases the escrow.

**Why this is enough:** it covers goods, land, power and machines, all the property on Mars. Hauling works from day one: buy a lot at A, sell it at B; the margin is the service price.

**Next (slice 3), and only these:**
1. **Hire:** time-bounded control of a thing. Paid in advance and streamed pro rata. Control returns exactly at the end. The lessee can't sell the thing. Default is impossible.
2. **Deliver-by:** an escrowed outcome, "X kg of material M arrives in a lot on parcel P by T". The lot ledger verifies it. Pay on delivery, refund at T. This one shape covers forwards, haul jobs and the DESIGN's task market.

Futures, shares and insurance stay out until someone shows a contract the server can verify.

## 6. Cold start

1. Minting begins for every account at the economy start, the first player landing, founder included. Season 0's stored energy and heaps are just property.
2. A player who landed a panel and a battery mints from the first sunlit hour. Roughly: 100 m² of triple junction at Jezero is about 360 MJ a sol.
3. A player who landed only machines has no joules. They sell what they make, or what they landed.
4. **The founder is a transparent producer with one public rule, make or buy.** It sells electricity at its landing-zone battery banks, and regolith and slab, when the price is at or above its own metered Mars cost. It bids for regolith at its feed bins when the price is at or below its own metered quarry cost. Its bids are capped by what its plants physically eat in a sol. It never lends, never trades for its own sake, and its book and balance are public.
5. The first loop: a new digger cuts regolith on its own plot, the founder's bid buys the lot and a founder Mule hauls it, and the player now has joules to buy charge at the landing-zone banks.

Not a subsidy: every joule the founder pays buys a good it uses, bounded by physics, not policy.

## 7. Abuse

| Attack | Smallest rule that holds |
| --- | --- |
| Spam orders | Full escrow: no money means no bid, no goods means no ask. Open orders capped at 20 plus 20 per landed ship. A minimum value per order (1 MJ). Orders per minute per account on the existing read and command budgets. |
| Wash trades | Self-cross is cancelled. The public tape shows both callsigns. The last price shown is volume-weighted over the last sol, so a single tiny print moves nothing. |
| Farming the founder | Its bids are capped by its plants' real intake, first come, and cost real dig work, so there is nothing free to farm. |
| Cornering | Allowed. Regolith and sunlight are everywhere, and own generation is always the fallback. |
| Selling the unreachable | An ask must name a lot or source that is reachable from open ground (route check at listing) or it is refused `unreachable`. A thing's state is public: caveat emptor. |
| Camping on a seller's plot | The access right covers only the route to your own property, and ends at collection or `collect_by`. |
| Mint gaming | Only captured energy mints, from server-computed generation. Nothing a client sends affects it. |

## 8. Verbs and screen

**MCP and HTTP (same rules):**

| Verb | What it does |
| --- | --- |
| `wallet_get` | Balance, escrow, minted per sol |
| `meter_get` | Owner, thing or site; time span; by kind |
| `lots_list` | Lots, filtered by site, owner or material |
| `cost_get` | A lot or thing, with its chain |
| `market_list` | Per site: instrument, last, bid, ask, Mars cost |
| `market_book` | One instrument's book |
| `market_tape` | Recent trades |
| `order_place` | Place an order |
| `order_cancel` | Cancel an order |
| `orders_list` | Your open orders |

The account stream gains `mint`, `fill` and `expire` events. The site stream gains the tape.

**Screen:**
- A wallet line: `1.84 GJ · +360 MJ/sol · escrow 40 MJ`.
- A market list of rows: `regolith@jezero  41 / 44 kJ/kg  cost 18`.
- Tap a row for a hairline ladder.
- Order entry is three numbers: side, quantity, price.
- At a site, tap a thing for `cost · ask` and an offer action.
- No panels.

## 9. Build order

**Slice 1, the meter and the mint.** This can ship on the live founder world now: spectators see the bases' energy.
- What it needs: the meter rows and rollup, hourly source checkpoints, idle `aux_W`, charge efficiency, `accounts` and `money_log`, `wallet_get`, `meter_get`, and the wallet line. Minting turns on at the economy start.
- Tests:
  - Per source: gross = captured + curtailed, and captured = Δstored + sent + losses.
  - Per machine: drawn × efficiency = Δbattery + Σ spent.
  - Σ minted = Σ captured.
  - Meter rows identical across restart, crash epoch and replay.
  - Pooling sums to 1.0.
  - tools/machines/check.mjs is no worse after the idle draw.

**Slice 2, lots and the spot market.**
- What it needs: lots and moves with `carried_J`, `cost_get`, the orders, trades and tape tables, matching, escrow, settlement, the reach-your-own rule in world-land, electricity entitlements in `shares()`, and the founder's make-or-buy program.
- Tests:
  - The money invariant after random order streams (property test).
  - No negative balance.
  - Reserved ≤ kg.
  - One owner per thing.
  - The trade survives a crash mid-transaction.
  - Mass conservation across ground, hoppers and lots.
  - Σ drawn = Σ increments + overhead.
  - Price-time order.
  - 1,000 accounts spamming at bounded CPU.

**Slice 3, contracts and processes.**
- What it needs: hire, deliver-by, cable power between neighbours (metered at both ends with loss), and plant processes (ice to water to O₂ and CH₄) that produce lots.
- Tests:
  - Hire control returns exactly at the end time.
  - Streamed pay equals elapsed share.
  - Refund at the deadline.
  - Cable send = receive + loss.

## 10. Open questions for João

1. **Money as a generation certificate, not a claim on stored energy.** Recommend yes, for the reason in section 2: there is no fungible instant money otherwise.
2. **Mint on captured or on gross generation?** Recommend captured: it rewards storage, which matters for Korolev's polar night, and stays physical.
3. **The founder trades by public make-or-buy, or stays out of the market entirely?** Recommend make-or-buy. Without it, players who landed no power have no first buyer. Retire it after N windows if it dominates.
4. **Can parcels be sold?** Recommend yes, as `thing:` instruments in slice 2. Land is property.
5. **Earth cost shown at all?** Recommend showing Mars cost first and Earth cost as a secondary number. Earth goods cost players nothing, so their price is set by scarcity until the next window.
6. **Machine wear in cost?** Recommend not until there is a wear model. Then add amortisation as one more meter kind.
7. **No money sink ever?** Recommend none. Prices float, and growth in supply is the colony's real output.
8. **Idle `aux_W` draw, though it will strand some founder machines that wait at night?** Recommend yes, and fix their programs.
