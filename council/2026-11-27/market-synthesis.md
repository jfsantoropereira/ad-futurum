# Ad Futurum market: proposal (NOT approved, nothing built)

Lead's synthesis of the council's three designs (Opus 5.5, Fable 5.2, Sol 6.2;
2026-11-27). The three originals are in council/2026-11-27/market-*.md.
Decisions that stand: the unit is the joule, no starting balance, money is
energy generated, no light delay, no economy on Earth, own what you landed,
plots and own power only, delivery is physical, agents use the same actions.

## What all three agree on

- The server does three things only: keeps title (who owns what), runs the
  meter (what energy went where) and holds escrow. It sets no price, charges no
  fee, gives no grant. No credit, no negative balance, no shorting, no shares,
  no futures, no insurance.
- Joules are created only by generation that was really captured (stored or
  used). Wasted generation creates nothing. Integer joules.
- Cost is information. Every good carries the energy that went into it and it
  is shown beside the price; it is never a floor, a cap or part of matching.
- Cost travels with mass. A machine's energy since its last delivery lands on
  its next load (so the empty return trip is paid for); loads mix by weighted
  average; a plant's output carries its inputs plus what the plant drew.
  Earth units carry the cost the code already computes (materials, 20%
  manufacture, 5 GJ/kg shipping). Wear is left out until parts have a life.
- Every order is fully escrowed (joules for a bid, the goods for an ask), so a
  spot trade cannot default. Settlement is one database transaction.
- Goods stay where they are when sold. The buyer gets a narrow right to enter
  the seller's plot to fetch what is theirs. This is a new exception to the
  land rule and needs a hostile-player review.
- The founder is an ordinary account with a published trading rule. It starts
  earning when the economy starts, like everyone else.
- Abuse: escrow does most of it. Plus no trading with yourself, a cap on open
  orders per landed ship, a minimum order size, forced expiry, the existing
  write limits, and nothing in the game rewards volume.
- The meter is missing five things today: idle draw (a waiting machine draws
  zero), charging loss (charging is lossless), a record of generation and of
  wasted generation, plants (they eat soil and energy for free and make
  nothing), and ownership and cost on bulk material.
- First slice: the meter and the ledger, with no trading. It runs on today's
  founder world and is the "extensive tracking" asked for.

## Where they differ, and the lead's pick

| Question | Opus | Fable | Sol | Pick |
| --- | --- | --- | --- | --- |
| What is a joule in an account? | A certificate that a joule was captured. Never destroyed. | Title to a real joule in a stationary battery at that site. Created when stored, destroyed when used. | A record of generation, burned as machines use power; a charged machine with no joules cannot work. | Fable. It is the only one where money is energy and cost and price are the same unit. Opus's never shrinks, so prices drift from costs. Sol's can leave a charged robot unable to move. |
| One money, or one per site? | One, instant between sites | Per site | One | Per site follows from backed money: energy cannot cross 4,200 km. Value crosses as methane or charged batteries. |
| Matching | Order book, price then time | Order book, and a taker may pick a named order (nearer can beat cheaper) | Pick and take, no automatic matching | Fable: book plus pick. |
| Selling electricity | A right to charge at the seller's bank | A socket with a price; holders redeem at par | Charged battery packs only | Socket first. Cables and battery trucks later. |
| Services | Later: hire, deliver-by | Contract with a bond, checkable conditions | One haul job, no bond | Fable's contract with a bond, hauling only, in the third slice. |
| Idle draw in slice 1 | Yes | Yes | Yes | Yes. It will strand some founder machines overnight; the fleet fix round is owed anyway. |

## The design in short (with the picks)

1. Money. Per site, the sum of all balances equals the energy in all stationary
   batteries there, checked at every checkpoint. Generation absorbed by your
   battery adds to both. Your machine charging, a plant running and losses take
   from both. A payment moves title, not energy: after A pays B, part of the
   energy in A's battery belongs to B and A cannot use it.
2. Electricity. Any battery can be a socket with a price set by its owner.
   Energy that is yours in someone else's battery can always be drawn at par.
3. Cost. As agreed above, shown as `COST` beside `BID / ASK / LAST`.
4. Exchange. One limit-order book per site and instrument: a landed unit, a
   kilogram of a material in a named container, a joule at a named socket.
   Plus plain `pay` and `give`.
5. Services, later. An escrowed payment, a bond from the taker, a condition the
   server checks itself (so many kilograms arrived in that container by then).
6. Cold start. Batteries land empty; machines land with a shipping charge that
   is never money. The first money is the first sunlight a player's battery
   absorbs. A seller needs no money to post an ask.
7. Screen. One line for the balance; a hairline table per site with cost, bid,
   ask, last; tap a machine for its energy by kind for the sol. Same actions
   over HTTP and MCP.

## Build order

1. Meter and ledger, no trading (works in founder mode now): energy by machine,
   by kind and by sol; generation, stored, used, lost and wasted per base; idle
   draw and charging loss; accounts; cost on things and on soil in containers.
2. Spot book. Needs landing and players commanding machines, which need the
   land layer reworked first (round 2 found it unsafe against hostile players).
3. Sockets between owners and haul contracts. Then cables, plant processes
   (true costs for water, oxygen, methane) and wear.

## Decisions for the owner

1. Backed money (title to stored energy), or a counter that only grows?
   Recommended: backed.
2. Money per site? Recommended: yes.
3. Does the founder trade (public rule: sells at its metered cost plus a
   margin, buys only what its plants use), or stay out? Recommended: it trades.
4. Is everything public (balances, holdings, trades, meters)? Recommended: yes.
5. Go for slice 1 (meter and ledger) now, ahead of landing? Recommended: yes.
Smaller: the 5 GJ/kg shipping figure (it is almost the whole cost of every
Earth unit); whether plots can be sold (recommended yes, in slice 2).
