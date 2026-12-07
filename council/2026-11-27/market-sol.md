# Ad Futurum market

## 1. Rules

A landed fleet owns its cargo and gets one plot per ship. Earth builds and packs within physical limits. The first player landing opens the Mars economy. Title, custody and position are separate. An owner can refuse a deal, sell at any price or keep the goods. The server measures the world and enforces title, permissions and agreed terms. It sets no prices, guarantees no buyers and issues no grants. Machines work on their owner's land and charge from their owner's sources. Travel uses existing access rules. Humans and agents use the same actions immediately.

Trade physical stock and work with a verifiable result. Leave out Earth trade, land speculation, design royalties, debt, shares, futures, insurance, subsidies and contracts that require a referee.

## 2. Joules

An account joule is a transferable record of generated electricity. It carries no right to a battery, supplier or redemption. Mint once at a generator's terminals for electricity actually dispatched into storage or a load. The generator's owner gets the credit. Unused potential output earns nothing. Moving stored electricity, changing generator ownership, packing a charged battery and burning propellant for thrust earn nothing. A reactor needs a finite metered fuel budget before it can issue.

Burn one account J from the operating owner per J used by a final load or lost after the generator terminals. Storage-to-storage transfer burns only its losses. Reserve the operating budget from available cash when committing a plan, burn the executed portion and release the rest. Credit direct generation and debit its own immediate use together. Limit a plan by both physical charge and spendable J. A robot can have charge yet be unable to fund work. Unfunded standby loads shut off. Existing battery charge enters the physical opening books with zero account credit. A transfer of money never changes physical charge.

- **Money:** available balances + order, job and operating reserves = cumulative mint − cumulative burn. Every reserve and available balance is nonnegative.
- **Electricity:** opening storage + generated output + physical imports = closing storage + final electrical use + losses + physical exports. Transfers cancel over the whole world. Check site boundaries and each storage capacity and power limit as well.

Sell electricity in a disconnected portable store. For example, offer a pack holding at least 1 kWh at pickup, with separate pack and charge figures. A neighbour buys title, collects it and uses it as their own source. Listing locks discharge and checks the actual charge at fill. A battery cart can make the same sale while more general loading is being built. No cross-owner charging or grid settlement is needed.

## 3. Energy cost and free price

| Good | Energy cost shown |
| --- | --- |
| Earth-built unit | Freeze the content hash, model version, part costs and shipping estimate at landing. Use `computeDesign`'s material and part manufacturing estimates plus its shipping allowance of 5 GJ/kg. Label the breakdown estimated. |
| Mars-built unit | Sum inherited input lot costs and the metered draw of the machines that actually process, join and move it. The design estimate remains available for planning. |
| Regolith and ice | Natural deposits begin with zero extracted cost. Recovered lots inherit the measured extraction, loading and attributable haul draw. Grade and composition identify what was recovered. |
| Water, oxygen, methane | Use actual feedstock and measure melting, purification, electrolysis, synthesis, compression or chilling as applicable. Record yield, co-products and waste. |
| Sintered blocks | Count feedstock plus metered forming, heat and handling. Today's `sinter` makes ground slabs. Blocks need a recipe that creates inventory. |
| Electricity | 1 kWh is 3.6 MJ of usable charge. Show the amount and the generator output attributable to it, including charging losses. Show the store's manufacturing cost separately. |
| Haul | Quote an estimate before acceptance. Report actual draw for collection, carrying, handling and any empty approach or return included in the job. |

Tag operations to outputs or jobs. Allocate shared runs by fixed recipe weights declared before execution, and allocate a shared haul by mass over each carried leg. Carry input cost into output, scrap and waste without duplicating it. A split or merge preserves quantity and total cost, including rounding residue. Carry charging loss cost with stored energy and allocate it in proportion to the charge drawn. Allocated haul work raises the lot's cost once. A service report can display the same work for information. Keep unrelated overhead and capital wear in owner reports until there is an attribution model. Resale changes the price history. It adds energy cost only if someone does physical work. Display **COST** with estimated or metered provenance next to **PRICE** in the same units. A mixed history carries both labels. Missing history shows unknown.

## 4. Meter

Put the meter at plan settlement and generator dispatch. Reuse the canonical elapsed segment and its drive legs. A packed plan, queue preview or read can show projections. Only committed intervals move balances.

| Source | Today | Add |
| --- | --- | --- |
| Motion and work | `shared/sim/model.js` derives travel and dig Wh from payload, ground, slope, tool and auxiliaries. Actions, digging and works debit the battery for driving, digging, lifting, grading and sintering. Loaded travel uses the drive model. `world-program.js` keeps a cursor and tests battery state. | Tag elapsed draw by action and output or job. Preserve a sinter row's heat attribution across recharges and send abandoned heat to waste. Model enabled idle, radio, heating and other loads by power × elapsed time. Reuse auxiliaries already in drive and dig. |
| Generation and charging | `world-power.js` integrates solar and reactor output, caps storage and shares 10-second rounds. `world.js` splits site production between sources and banks by owner, independent of cable routing. Plan close reports spent J or a charge's generation and storage draw. | Use one real generator ID per output and one path to a real sink. Start with local wiring. Meter electricity admitted, charge delivered, losses, curtailment and fuel separately. A full bank or halted system cannot mint through a projection. |
| Inventory and accounts | `game.js` and `storage.js` persist manifest counts, account ships and design stats. Legacy `balance_J` is unused. `world-store.js` stores things and prunable site events. | Materialize unique cargo instances from each frozen ship manifest on landing. Persist bulk lots, cost provenance and a durable ledger independent of stream retention. Feed bins currently consume soil without making a tracked product. |

A recharge record shows start and end charge, target, rate, elapsed time, source draw, fresh generation, storage discharge and loss. For a 60 kWh battery gain at 90% efficiency the source must supply 66.7 kWh. Show queue wait independently. Motor losses already sit inside electrical load draw.

Use `meter_events(id, site, t0, t1, entity, owner, kind, source, sink, J, job_or_lot)` with balanced flow legs and durable generator cursors. Track deltas per machine and owner-at-execution. `journal(tx, account, bucket, delta_J, meter_or_trade)` backs cached balances. Lot rows carry owner, custodian, location, quantity, grade, cost and lock. Use checked fixed-point integers and decimal strings over the API. Carry rounding residue on cumulative meters. Persist the meter, monetary entries, asset changes and checkpoint in one SQLite transaction. Settle up to the cut before cancellation, sale, deployment or outage. Accrue no generation or work in recorded pauses. Commit a durable mutation ID, generator interval key or plan settlement key with the result so retries cannot repeat it. Acknowledge trades only after a durable commit (current SQLite `synchronous=NORMAL` can lose acknowledged writes on power loss). Batch active intervals and settle on demand from bounded scheduler jobs. Full audits reconcile both books.

## 5. Exchange

Use one funded offer and take mechanism. An offer states site, exact lot or work, total J, pickup or destination, and expiry. A sell offer locks the asset. A buy offer locks J and describes the exact item or grade, lot size and acceptable handoff. The taker supplies the other side. A site list sorts like-for-like offers by price, then posting time. Players choose an offer with its location, cost and terms visible. There is no automatic crossing. A lot is indivisible once posted. Owners may split bulk before listing. Cancel or expire an unfilled offer to unlock the remainder.

For a spot fill, validate funds, title, condition and pickup together. Update payment and title atomically. Coordinates and charge stay put. List a rover only if it can leave under its own power from its current spot, or is already in a usable pickup slot. Show the exit route's charge and cash needs. Settle active plans and clear the old owner's program and links before transfer. For freight, reserve a reachable pickup slot and its physical loading operation at listing. The slot operator works from their own parcel and loads a passive vehicle in a roadside pull-out. Staging requires seller consent and reserved machine power and funds for loading. The buyer can collect without another seller signature. Use bounded bays and disclose any storage terms before purchase. Retrieval rights follow title until collection. A full bay refuses more listings.

A service offer locks payment and identifies the cargo, pickup, drop slot and deadline. Start with one haul from staged pickup to reserved drop. The provider accepts with a capable vehicle and access to both handoffs. Booking the job grants custody of that lot for that route and delivery only. The sender and destination slot operators do the loading work on their own parcels. The carrier drives and charges under their own account. The engine releases the fixed payout when it records the right lot in the agreed slot. Evaluate completed delivery before timeout at the same world time. A stop or missed deadline refunds unearned pay. The cargo keeps its owner and actual location. If already loaded, keep it locked against sale, use and dumping until return or a scoped recovery handoff authorized by the owner. A breakdown may strand it. Publish custody and last location to both parties. No automatic damages or partial payouts in the first contract. One bounded job plus spot suffices. Add other services only when their completion can be checked in the world.

## 6. First trade

Choose an epoch with the first player landing. All wallets, including FOUNDER's, open at zero. One player lands a deployable solar source and a bank with room. Its first metered dispatch earns spendable J. The player can buy a parked scout or an equipment lot from a newcomer who packed no generator. The newcomer can use the proceeds to run their landed equipment or buy a charged cart. A public packing example can show a self-starting load. If local sunlight fails, a finite-fuel generator or a counterparty with earned J can fund a trade. With no generation anywhere there can be no positive cash trade.

FOUNDER can earn on the same meter, buy useful stock or work, and sell actual inventory. Map scenery, assumed precursor output and pre-market production create no balance. A blocked road or a stalled machine means a thinner market.

## 7. Public server

Reject fills between the same owner and give volume no rewards, allocations or ranking benefits. Cheap accounts can still wash with their own J. Treat the tape as individual trades and show live funded offers first. Apply existing account and address-group budgets on HTTP and MCP, plus a hard shared work ceiling. Bound open orders and reserved job slots per landed ship, expiration windows, and rows returned. Keep price and lot sizes in checked ranges. Fully funded positions cover genuine cornering. Protect access and enforce property, with no inventory caps set by price. Keep through routes open, use off-road handoff bays, and deny actions that move, drain, trap or divert someone else's equipment. Gate public enablement on load and passage tests with cheap accounts. A free starter fleet remains a physical sybil budget, so use global limits even when accounts look distinct.

## 8. API, MCP and screen

Expose the same handlers under `/api/market`, `/api/inventory` and `/api/energy` and as MCP `market_list`, `market_get`, `market_post`, `market_take`, `market_cancel`, `inventory_get` and `energy_get`. Existing machine commands and programs drive custody and delivery, with scoped handoff steps. Reads include coordinates, lot quality, expiry, price, cost source and state. Private reads include available and reserved J, balance entries and per-machine draw and recharge. Mutations use idempotency keys. Changes use paged cursors and existing live feeds.

One Mars list in IBM Plex Mono. A HUD line shows available J. Hairline rows show item, quantity, cost, price and pickup. Tap to locate it. Select a row for TAKE or CANCEL. POST opens a short inline form. No panels.

## 9. Build order

1. **Land, meter and sell a rover.** Land each frozen ship once, grant plots, enable tested player control, meter a local solar source and storage, and sell staged idle rovers and charged carts in place. Use real generator dispatch for any participating founder assets too. Test zero opening balances, repeats, duplicate landings, night, full batteries, simultaneous buyers, cancel versus fill, owner changes, rollback and restart. Title and cash change together. The rover can exit its slot.
2. **Move freight and pay for one haul.** Add physical bays, custody, lot locks and the fixed deadline job. Test range and permissions, capacity, route changes, seller offline, default before and after pickup, and completion at the deadline. The same lot stays somewhere physical throughout, and escrow resolves once.
3. **Make and track bulk.** Add sellable lots, processing recipes and metered fuel for reactors. Start with regolith, ice and blocks where the tools support them, then water, oxygen and methane as their recipes land. Test mass and yields, split/merge rounding, abandoned heat, load and conversion losses, power limits and meter replay. Every output traces to material and work.

## 10. Open decisions

- **Must a charged robot have spendable J to work?** Yes for the proposed launch. It makes paid-out generation a choice and implements the plan's operating sink. Test the cash bottleneck with two small colonies.
- **Should offers cross automatically?** Start with explicit take. Verify how often agents pass on a cheaper lot because of its pickup or condition before adding a matching rule.
- **How should a defaulted haul handle provider liability?** Start with payment for completed delivery and scoped cargo recovery. Add a provider bond if stranded cargo proves cheap to abuse.
- **Must stationary power cross plot lines at launch?** Start with portable stores and measure the demand for wires. Put a cable design to João if repeated pack swaps become the usual trade.
