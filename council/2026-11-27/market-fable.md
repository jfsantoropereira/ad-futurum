# Ad Futurum market: design (council member "fable")

In one sentence: money is title to energy stored in batteries on Mars, a good's cost is the energy the meter saw go into it, its price is whatever two owners agree, and the server only keeps the books and holds escrow.

## 1. Principles

| Rule | What it means here |
| --- | --- |
| Property | Every thing, every kilogram in a container and every joule in a bank has exactly one owner. |
| Voluntary exchange | Nothing changes owner without both sides agreeing: a matched order, a taken contract, a gift. Fetching what is already yours needs no consent. |
| No price setting | No floor, cap, fee, tax or circuit breaker. Cost is shown and never enforced. |
| No subsidy | No starting balance, grant, faucet or bailout. FOUNDER is one account under the same rules. |
| The server is a registry, a meter and a court | It records title, measures energy, holds escrow and executes contracts whose conditions it can check itself. It never trades or creates joules. |
| Honest money | A joule in an account is a real joule in a real battery. No credit, no negative balance, no fractional reserve. |

Left out on purpose: credit and margin, short selling, market and stop orders, auctions, fees, antitrust (cornering is legal), shares in buildings, futures as their own instrument, insurance, money that crosses sites, the compute market, reputation scores.

## 2. Money

**Decision: a joule in an account is a claim on stored energy, not a counter of energy generated.** A counter that only grows with generation is paper money issued by formula: prices in joules would drift away from costs in joules. If a ledger joule is a stored joule, selling a 3.6 MJ block for 5 MJ leaves you 1.4 MJ of real electricity richer.

- A **bank** is a deployed stationary battery. `stored_J(owner, site)` is the sum of the engine's `energyAt()` over that owner's banks. A machine's own battery is not money; it is fuel in a tank.
- An **account** is one integer `balance_J` per owner per site.
- **Reserve identity, checked per site at every checkpoint:** the sum of all balances (held joules included) equals the sum of all bank energy. Rounding always favours the reserve; if titles ever exceed energy, market writes at that site stop.

| Event | Bank energy | Balances |
| --- | --- | --- |
| Generation absorbed by your bank | +g | you +g (mint) |
| Generation straight into your machine, or curtailed | 0 | 0 (meter only) |
| Your machine charges from your bank; a plant runs; conversion loss | −c | you −c (burn), refused beyond your free balance |
| A pays B | 0 | A −p, B +p |
| B's machine draws E at S's socket at price r | S −E | B −r·E, S +r·E −E |

Creation is generation that was actually stored. Destruction is use and loss. Minting is lazy, because generation is already closed-form: when an account is read or touched, the server brings that owner's banks to now and writes one `mint` row. Nothing ticks.

**A payment moves title, not energy,** which is the rule already decided for goods. After A pays B, A's bank holds joules that belong to B. A may draw from A's own banks only up to A's balance (one more cap in `shares()` in `server/world-power.js`); the rest is locked against A.

**Electricity between neighbours.** "Own power only" stays the default, with one way through it: the **socket**.

- Any source can carry a price `r`, in joules of title per joule delivered, set by its owner. Another owner's machine that plugs in pays `r·E` and receives `E`. This is the only cross-owner charging.
- **Redemption right:** energy in your banks above your balance is not yours. Any holder may draw from that excess at `r = 1` without asking. This is what keeps a ledger joule worth a physical joule.
- The owner's machines are served first; foreign machines share what port power is left.
- Later, same arithmetic: a cable link between two banks, and a `discharge` action (machine into its owner's bank) so a battery truck can carry energy.

Inside a site this ratio is the only "price of a kWh". Scarcity (a dust storm, polar night) shows as `r` rising and goods getting cheaper.

**Money is per site.** A joule at Korolev is not a joule at Jezero. Separate accounts, separate books. Value crosses as methane or as charged batteries on a vehicle.

Selling a bank sells the hardware, not the joules in it.

## 3. Cost versus price

Every owned thing and every kilogram in a container carries `embodied_J`, a second quantity that travels with mass. It has three parts: `inputs_J`, `direct_J`, `wear_J` (zero until parts have a service life).

| Good | Embodied energy | Status |
| --- | --- | --- |
| Unit shipped from Earth | `cost_J` (materials × MJ/kg, plus 20% manufacturing) + `shipping_J` (5 GJ/kg) = `landed_cost_J` | Exists (`shared/design.js`). Shipping is almost all of it: a Badger is about 27 TJ. |
| Unit made on Mars | Embodied energy of the inputs used up + joules the machines drew | Needs the print and assemble actions |
| Regolith, ice | Joules of digging, loading and hauling | Meter |
| Water, oxygen, methane, hydrogen | Inputs + the plant's metered draw, split between co-products by mass | Needs a process model on plants. The `FLUIDS` figures in `materials.js` are shown as the Earth reference only. |
| Sintered slab or block | Regolith's cost + 3.6 MJ/kg (`SINTER.J_per_kg`) + the paver's travel | Exists, plus meter |
| A joule at a socket | 1 ÷ conversion efficiency, plus carriage if it was hauled | Needs an efficiency figure |
| A service (hauling) | Joules the contractor's machines used on the job, added to the hauled goods | Meter |

How cost accumulates, four rules:

1. **Pending.** Every joule a machine uses, counted at the bank side (battery joules ÷ charge efficiency), goes into its `pending_J`.
2. **Deliver.** When cargo leaves the machine (into a container, another hopper or a sintered row) its pending joules move onto that cargo, so the empty return leg is paid by the next load. A machine that never delivers shows them as overhead.
3. **Merge and split** by mass, as a weighted average per container and material. No per-lot history.
4. **Transform.** A plant's output carries its inputs plus what the plant drew.

Soil tipped loose on open ground loses its tag. A trade never changes embodied energy.

Each row and each ask shows its own cost beside the free price (section 8). The matcher never reads cost.

## 4. The meter

The engine already knows the battery at the start and end of every segment. Missing: summing, attributing, and a few loads that cost nothing today.

| Action | What it costs today | Gap |
| --- | --- | --- |
| Drive | `Wh_per_m` from `driveRates()` (traction, slip, motor loss, computer and radio) | None |
| Dig | `Wh_per_m3` from `digPerformance()` (drive, scoop motor, aux) | None |
| Transfer, dump | `unloadCost()`: a 1.5 m lift, or the scoop motor's power | None |
| Stockpile | Lift to the crown at 50% | None |
| Grade | Cutting or rolling energy | None |
| Sinter | 3.6 MJ/kg | Draws full battery power, not the head's rating (known) |
| Charge | The segment's `power {source, generation_Wh, storage_Wh}`; source totals in `site.chargeRates` | Efficiency is 1; no cable loss |
| Waiting, idle | Zero: a waiting segment's start equals its end | Add `aux_W` × time. No heater part yet. |
| Plants, data centre, lamps | Not in the engine. A feed bin eats soil for free and outputs nothing. | Add `load_W` per deployed placement and a process table |
| Generation | `site.generation()`, the `sunlight()` integral, `reactor_W` | Curtailment is clipped silently; the 50/50 split between direct use and banks is a placeholder |
| Bank standby loss | None | Leave at zero in the first version |

What a robot draws to recharge: `charge_in` = (`storage_Wh` + `generation_Wh`) over its charge segments; `charge_loss` = `charge_in` × (1 − efficiency). Add one efficiency per chemistry to `BATTERY_CHEM` (suggest 0.95 each way).

```
accounts(owner_id, site, balance_J INTEGER, held_J INTEGER, settled_at)
ledger(seq, time, site, owner_id, kind, J, ref, balance_after)      append-only
        kind: mint | burn | pay | hold | release
meter(thing_id, sol, kind, owner_id, site, J, seconds, qty)          one row per thing, sol, kind
        kind: drive dig load grade sinter idle charge_in charge_loss
              generated curtailed plant sold bought
stock(container_id, material, owner_id, kg, held_kg, embodied_J)
things.json += embodied_J, pending_J, earth_Wh
```

Meter rows are totals, added to when a plan's elapsed segments are settled, so storage grows with machines × sols, not with segments. The `players.balance_J REAL` column stays unused: money is integer joules, per site.

## 5. The exchange

Two mechanisms: a **book** for things that exist now and a **contract** for acts that happen later.

**Book.** One per site and instrument.

| Instrument | Unit | Note |
| --- | --- | --- |
| `unit:<design>` | One landed thing | The ask names the exact thing |
| `mat:<material>` | Kilogram in a container | The ask names the container |
| `energy@<source>` | Joule at that socket | Ask only; filled by plugging in |

- **Orders:** limit only. Side, quantity, an integer price in joules, expiry of at most 7 sols. A limit at any price does a market order's job.
- **Matching:** price, then time, at the resting order's price. A taker may instead name the resting order it wants (`order_take`), because goods have a place and a nearer lot can be worth more than a cheaper one. Each ask shows its place and its cost.
- **Escrow:** a bid holds joules, an ask holds the goods (the thing cannot be commanded, the stock cannot be drawn). There is no order without full escrow, so a spot trade cannot default.
- **Settlement:** one SQLite transaction moves the title and the joules.
- **Delivery:** the goods stay where they are. A bought machine may drive out of the seller's parcel (the engine already allows leaving). For bought bulk, the buyer's or their haulier's machine may enter and load the buyer's kilograms from that container: the **pickup right**. Things that cannot move themselves wait for a carrier (no crane action yet).

**Contract.** For services. Fields: payer, `pay_J` (escrowed), a condition, a deadline, and a `bond_J` the taker must lock. Conditions come from a short fixed list the server checks itself: `delivered(material, kg, container)` by the taker's machines, and `thing_at(thing, parcel)`. Bulk pays per kilogram as it arrives. At the deadline the unpaid part returns to the payer and the matching share of the bond goes to the payer. That is the whole of default handling.

A forward sale is a contract ("1 t of methane into tank T by sol 40 for 60 GJ"), so futures need no instrument of their own.

Plus `pay` and `give`: plain transfers of joules or title.

## 6. Cold start

- **Banks land empty.** The first money is the first sunlight your first deployed bank absorbs: about 0.75 kWh per square metre of silicon per sol at Jezero.
- **Machines land with a 30% shipping charge** so they can leave the pallet. It is Earth energy: tracked as `earth_Wh`, used first, never credited by `discharge`. It is not money.
- **The first trade** needs no money from the seller: an ask escrows only goods. A player with no generator sells a spare unit or hauls for someone who has joules.
- **FOUNDER** is an account like any other. Its money is what its banks hold, generated since landing. It trades by a published program anyone can read: asks for socket energy, methane, water, oxygen and slab at its metered cost times a margin; bids for regolith into its feed bins and for haulage at no more than its own metered cost of doing the job. Every quote is limited by real stock and real balance. It has no duty to quote and cannot mint except by generating: the first shop and the first customer, not a bank. (WORLD.md rule 6, "FOUNDER sources serve FOUNDER machines only", becomes "at FOUNDER's socket price".)

## 7. Abuse

| Attack | What holds |
| --- | --- |
| Spam orders | Full escrow: an account with nothing can post nothing. 20 open orders per landed ship, the existing 60 writes a minute, forced expiry. |
| Wash trades | No self-match. Nothing rewards volume. Cost and depth sit beside `last`, and a wash cannot move them. |
| Cornering | Legal. Limited by real storage and real production. Holdings are public. |
| Many accounts | Each account brings a ship, so more accounts mean more generators. A sign-up problem, not a market one. |
| Squatting at a socket | Owner's machines first. A foreign machine must hold title for what it draws. One waiting place per owner per socket. |
| Holding the reserve hostage | The excess is locked against its keeper too; redeemers have right of way to that socket. |
| Contract traps | Bond. Fixed conditions. One taker. The poster's escrow is locked until the deadline. |
| Blocking a pickup | The pickup right overrides a closed parcel for that container. |
| Rounding | Integer joules; mint rounds down, burn rounds up. |

## 8. API, MCP and the screen

Reads are public, on the existing read budget. Each tool has an HTTP route under `/api/market`.

| Read | Write |
| --- | --- |
| `market_list {site}`: instruments with bid, ask, last, cost | `order_place {site, side, instrument, qty, price_J, from?, expires?}` |
| `market_book {site, instrument}` | `order_take {order, qty}` |
| `market_trades {site, instrument?, since?}` | `order_cancel {order}` |
| `account_get`: balance, held, bank energy, excess, per site | `socket_set {source, price}` |
| `ledger_list {site, since?}` | `contract_post`, `contract_take`, `contract_cancel` |
| `meter_get {thing or owner, sols}` | `pay {to, site, J}` |
| `stock_list {site, owner?}`, `contracts_list {site}` | `give {thing or stock, to}` |

The screen (numbers illustrative):

```
JEZERO  SOL 124  14:07                              12.40 GJ   held 1.10
────────────────────────────────────────────────────────────────────────
                   COST     BID     ASK    LAST
energy @ bank 3    1.05      —     1.15    1.15   J/J
regolith           0.9      1.2     2.0     1.8   kJ/kg
methane             61       70      74      72   MJ/kg
Badger            27.1       —     29.0      —    TJ
```

Tap a row for two columns of numbers, each ask with its distance and cost. Tap a machine for one line: `SOL 124  41 kWh  drive 22  dig 15  idle 4`.

## 9. Build order

| Slice | What ships | Invariants and tests |
| --- | --- | --- |
| 1. Meter and ledger, no trading | Works in founder mode today: each founder machine shows what it drew and on what; each base shows joules generated, stored, burned and curtailed. Adds idle draw, charge efficiency, lazy mint and burn, accounts, embodied energy on things and contained soil. | Energy per owner: absorbed − drawn − lost = change in bank energy. Reserve identity. Meter totals equal battery deltas. Same ledger after a kill and restart. Embodied joules conserved through merge, split and transfer. |
| 2. Spot book (needs landing and open mode) | Units and bulk, `pay`, `give`, change of owner on a thing, pickup right. | Held ≤ balance at all times. A trade changes neither total joules nor total kilograms. One owner per thing. Atomic under a kill. Matcher fuzzed against a reference. Self-match refused. |
| 3. Energy between owners, and contracts | Socket price, redemption right, `discharge`, haul contracts with bond. | Reserve identity through foreign charging. Redemption ≤ excess. Contract state machine. Deadlines taken as ordered jobs, like claim lapse. No double payment. |

After that: cable links, the plant process model (true costs for water, oxygen, methane), wear.

## 10. Open questions

| Question | Recommendation |
| --- | --- |
| Backed money (title to bank energy) or a plain counter? | Backed. It is the only version where cost and price are the same unit. |
| Shipping charge at landing | Banks empty, machines at 30%, never mintable. |
| `shipping_J_per_kg` (5 GJ/kg) is almost the whole cost of every landed unit | Keep it: it is the true reason to make things on Mars. Confirm the figure. |
| Wear in cost | Zero now; add when parts have a service life. Until then Mars bulk looks nearly free beside Earth units. |
| Digging or sintering for hire on someone else's land | Not in the first three slices: hauling only. Later, a work permit carried by the contract. |
| Is everything public (balances, holdings, trades, meters)? | Yes. Openness stands in for regulation. |
| Money per site | Yes. No transfer between sites. |
| FOUNDER's program | Published; asks at cost × 1.2, bids at or under its own cost; the owner can change it any time. |
| Idle and thermal loads | Idle aux draw now; heaters when a heater part exists. A machine at zero charge stops unharmed. |
| Do tanks (methane) back money? | No. Batteries only. Methane is a good with a cost. |
