# Council review: opus (Claude Opus 5.5)

Build 1b6e70c, range 896216f..1b6e70c. Reviewed and run in an export at
adf-market-data/council/opus/src (commit archive, node_modules linked). Nothing
in the repo, live, staging or any unit was touched; the only repo write is this file.

## Verdict

Safe to deploy on the owner's go. Nothing blocks it. On deploy day nobody has a
plot, so the economy does no work until the landing on 10 Dec. The money core
held up under every attack I tried. The findings below are integrity gaps at
the edges (plot gift, plot sale with a rented-out bank), one line of MARKET.md
that the API contradicts, and a stale runbook. **Score: 8/10.**

## Findings, by severity

### Blocker
None.

### Should fix before deploy

1. **A plot gift moves only the land and strands the giver's things on it.**
   `server/econ/writes.js:73` calls `setParcelOwner` alone. A sale carries
   "a plot with everything on it" (`market.js:56-75`). Reproduced
   (`server/test/opus-attack.test.js`, "plot gift"): the gift is accepted,
   the giver's 100 MJ bank stays the giver's and stands on the recipient's
   plot, and the giver is left with 0 plots. With no plot the giver can no
   longer sell, pay or redeem, and the recipient can never use or clear the
   bank. Smallest fix: build the gift's asset list with the same
   `transferable()`/`change()` path as a plot sale, including
   `canSpend(from, 0)` for banks. The alternative is to refuse plot gifts
   while the giver has things on the plot.
2. **A plot can be sold while a placement on it is rented out. The placement
   then comes back onto the buyer's land.** `members()`
   (`market.js:56-62`) skips rented things, and `free()` never sees them
   because the world owner is the renter. Reproduced ("plot sale while a bank
   on it is rented out"): the sale goes through. At the rental's end the bank
   returns to the seller, who now has no plot, and stands at [10,10] on the
   buyer's plot. The buyer paid for "everything on it" and never sees it in
   the offer. Pledged things already block a plot sale; rented-out ones
   should too. Fix: in `transferable()` for a plot, refuse `asset_promised`
   if any thing on it has `store.rental(id)?.lessor_id === from`. Apply the
   same check to plot gifts and plot foreclosures.
3. **"Shipping energy is in no number" (MARKET.md, rule 7) is contradicted.**
   `shared/design.js:1065-1066` still sends `shipping_J` and `landed_cost_J`
   in every design's stats. The staging server shows them on
   `GET /api/designs/f165c346943c`: shipping_J 21.5 TJ. The code predates
   this build (it was in 896216f), but this release is where the rule
   becomes true. Fix: delete the two fields, and update the snapshot in
   `server/test/design.test.js:18`.
4. **The runbook is not for this commit.** docs/API.md "Release: the economy"
   says "Rehearsed at d1e5fb9". It still lists the killed-run audit fault as
   an open finding, which 2ac3907/e6560ca/52f2d80 fixed. Other
   migration-relevant commits landed after that rehearsal: caf94a7 (reseed
   keeps soil and bank energy), 054eeac (containment) and 4e54de7.
   docs/ECONOMY.md:8 still says "Status: slice 1 … in progress". I re-ran
   the rehearsal at 1b6e70c (below) and the numbers match the runbook. Fix:
   change the commit to 1b6e70c, add my numbers or rerun theirs, and drop
   the stale "Open finding" and status lines.

### Can follow

5. **No kill switch for the grid or landing behaviour without a code
   change.** `GRID.enabled` is a constant (`server/grid-config.js:2`). If the
   grid misbehaves after landing, turning it off needs a code change and a
   restart. Make it an env var defaulting to on.
6. **Power and soil orders have no 7-sol limit.** `energyTerms`
   (`delivery.js:147`) and `sellerTerms` (`grid.js:31`) only check
   `expires > now`. Reproduced: a bank buy of 1 TJ at 900 mJ/J with
   `expires` 1,000 sols away is accepted with 0 J held. It is harmless
   (no hold, and it uses a posting slot), but it is inconsistent with
   sell/buy offers (`market.js:160`). Cap it at `WEEK`.
7. **Machine par draws at any debtor's bank are not on the page.** They
   also give the creditor a right to enter the debtor's plot
   (`market.js:511-521`, ECONOMY "Sockets … par"). MARKET.md names only
   "pull it over the grid" and "plug in at a priced battery". Grid
   redemption already makes title redeemable. Deleting the par branch
   removes `drawsAtPar`/`par` from `wallet.reservations` and one entry
   right, with nothing on the page lost.
8. **A visitor can linger.** After a socket charge or a discharge into a buy
   order, nothing moves a visiting machine off the host's plot. The MCP text
   only asks the visitor to `go_to` out (`routes.js:21`). A parked foreign
   machine protects its wheel footprint from the host's digging (4e54de7).
   This comes from reading the code; my reproduction was inconclusive.
   Fix: end a visit with an automatic egress drive, or let the host send
   the visitor out.
9. **Ledger growth is rate-limited, not bounded.** Measured: one creditor
   opened 3,660 one-joule redemptions in a simulated hour (throttled at
   about 1/s). The links drain every round, so the grid round stays at
   1.7 ms. But every one writes a ledger row, a delivery row and a tape row,
   about 88k rows per sol per account. Pay has the same 1/s ceiling. This
   is acceptable for 6 players. Watch the DB size after the landing.
10. **`books_error` holds need a person, and live has no admin key.** A
    restart retries the settlement, so a restart is the only remedy. Put
    that in the runbook as the procedure.

## Simplicity: what I would delete or merge

- **Fix the `econ_market` schema now, while live has no economy rows.**
  `CHECK(kind IN ('sell','buy','rent','loan'))` (`market-store.js:7`) makes
  energy buys, soil orders, power sells and redemptions masquerade as
  `buy`/`sell`. Their real kind is then inferred from JSON
  (`market-store.js:52-58`), and `json_type(terms,'$.grid_kind'/'$.ordered_J')`
  appears in about 10 queries. Store the real kind
  (`energy`, `delivery`, `energy_sell`, `grid_redeem`). After deploy this
  needs a migration; today it costs nothing.
- Delete the machine par draw (finding 7).
- Merge the two price bases of energy buys (`price_basis: given | delivered`,
  `delivery.js:136-177`) into one, "per joule given". Bank buys would then
  differ from fabricator buys only in the hold.
- Trade-tape extras: the ten-sol median, its count, and round-trip
  flagging. The page asks only for "what that design last sold for".
  Keep last sale; the rest can go.
- The 1-J rounding holds on rentals and loans (`rounding_J`) and the
  ±1 J juggling in `neutralBank` (`market.js:134-145`) all exist because
  balances floor each owner's total bank energy to whole joules. Not for
  this release, but titles in mJ would remove all three.

## Rule integrity (question 3)

Checked and found sound:
- Holds: the owner's own machines and fabricators respect them.
  `bankFloor` = held + pending − title + unpaid income (`market.js:498-506`)
  feeds `owed`, which `world-power.js:366` and `world-fab.js:64` use.
- Zero-hold bank buys: payment is `min(backed, floor(received/1000))`
  (`delivery.js:175-176`), so the buyer never owes more than arrived.
  Seller bank sources are capped by `spendable_J` (`grid.js:177-190`).
  Surplus comes from metered curtailment only.
- Takes re-check both sides (`market.js:318-329`). Foreclosure leaves the
  borrower enough title to cover existing promises (`market.js:398-399`).
  Rental returns release the hold before charging, so a renter cannot block
  the return from the money side.
- Rounding cannot create money: balances are floors of physical energy and
  titles sum to zero. Rounding only shifts ≤1 J against the receiving side.
- Foreign keys are on in node:sqlite, so holds cascade with their offers,
  and the audit checks orphan holds (`audit.js:333-343`).
- Not found: any way to take another player's energy, money or things
  without their agreement, any negative balance, or any money creation
  outside the reactor→discharge path the page allows. The gaps found are
  ownership edges (findings 1, 2, 8), not money.

## What I verified myself

- `npm test` in the export: **437 pass, 0 fail, 1 skipped** (438, 68 s).
- **Migration at 1b6e70c** on a copy of `adf-20261130T1000Z.db`, through
  `server/index.js` with production's environment (rehearse.mjs `first`,
  10-min watch):
  - first start 1.94 s; restarts 0.62–0.82 s;
  - balance_J cleared for bia, test and Prime; PUBLIC added with 6 reactors;
  - ships 5→15; designs 49→72; 104 placements adopt new designs; 80
    machines with no new design; programs 26 changed, 3 added, 1 removed;
  - 16 econ tables; landing reserved at 2026-12-10T01:21:13.042Z;
  - sessions, keys, cargo, manifest and placements unchanged;
  - exhibit: 33 of 80 machines changed in 10 min, the 12 expected stops
    (at_grade 6, cancelled 4, no_soil 2), none under 6%;
  - 3 SIGKILLs: integrity ok, nothing changed.
  This matches the runbook's expected numbers.
- **Rollback at 1b6e70c**:
  - old code on the new DB: 7 excavators stopped `invalid stored program or
    plan`; 104 placements and 45 design_owners rewritten (as documented);
  - real rollback: DB restored in 0.01 s, code in 0.34 s, old server up in
    2.9 s, equal to the pre-deploy backup.
  The runbook's "restore DB and code together" is correct and necessary.
- Attack tests in `server/test/opus-attack.test.js`: redeem flood, plot
  gift, plot sale with a rented-out bank, uncapped power order. Results are
  above.
- Staging (4312), read only: design detail exposes `shipping_J`.

## What I could not verify

- A soak of more than 10 real minutes at head, and the 100-sol simulations
  (I relied on PLAN's records for those).
- Whether a visitor can be parked indefinitely (finding 8): my test did not
  advance the world.
- Whether any player action can force a `books_error` hold onto another
  player's bank. I read the throw sites in `settleEnergy`, `settleDelivery`
  and socket metering, and found no trigger.
- The client, real phones, the tunnel, systemd.

## What makes it a 9

Fix findings 1–3 (each a few lines plus a test). Re-stamp the runbook at
1b6e70c (finding 4). Make `GRID.enabled` an env switch. Change the
`econ_market` kinds before the first economy row exists.
