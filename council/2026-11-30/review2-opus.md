# Council review, round 2: opus (Claude Opus 5.5)

Commit d24eb7a (server code e1797fe), range 1b6e70c..d24eb7a. Read and run
from an export in `adf-market-data/council/opus2/src`, with node_modules
linked. Probes are in that export at `server/test/zz-opus2-probe.test.js`,
and the rehearsal output is `adf-market-data/council/opus2/first.out`. This
is the only file I wrote in the repo. I did not touch live, staging, any unit
or the backups; I worked on a copy of `adf-20261130T1300Z.db`.

## Verdict

**8.5/10. Ready to deploy on the owner's go. I am satisfied, with one item to
fix before the landing.**

- Every round 1 blocker from all three seats is fixed in code. I checked them
  with the suite, read the code and ran my own probes.
- I found no way to gain energy or money and no negative balance. Books did
  not drift after kills or gifts in the middle of a flow.
- The new findings are about operations, not money. The most useful one: the
  sol-boundary audit that the runbook relies on stops giving a verdict once
  trading starts.

## Findings

### Blocker
None.

### Should fix before deploy

1. **Runbook step 1 will stop the deploy on a second load-sensitive test.**
   - The full suite at d24eb7a gave 466 pass, 1 fail, 1 skipped, at load
     average 26.
   - The failure was `server/test/econ-api.test.js:140`
     ("answered 196", expected under 120). It is the per-minute read limit,
     and the window probably rolled over during the loop. Alone it passed
     twice.
   - The runbook (`docs/API.md`, step 1) excuses only
     `hardening.test.js`; "any other failure stops the deploy".
   - Smallest fix: name this test in step 1 as well, or make it start its
     loop at the beginning of a fresh minute window.

### Should fix before the landing (10 Dec)

2. **The sol-boundary books audit replays the whole ledger, so it goes to
   `incomplete` for good soon after trading starts.**
   - `books.js:31` calls `auditEconomy` with no `since`. `audit.js:189`
     scans `econ.ledger(site)` from seq 1, under a 100 ms budget
     (`books.js:6`).
   - Measured with probe C at load ~26:

     | Ledger rows | Full audit | Verdict |
     | ---: | ---: | --- |
     | 20k | 52 ms | `clean` |
     | 100k | 315 ms | `incomplete` |
     | 300k | 883 ms | `incomplete` |

   - Each link that moves energy writes one ledger row per 60 s round. That
     is about 1,480 rows a sol per link that flows all day.
   - A few dozen links that flow all day pass ~40k rows within a sol or two.
     After that the runbook's daily check (step 8, "`incomplete` … Report it")
     reports the same thing every day and audits nothing.
   - This is not a safety issue: the audit is diagnostic.
   - Smallest fix: store per-site title totals at the last audited seq, and
     replay only `seq > checkpoint`. Or let the audit continue across sol
     ticks with a cursor, as the grid round now does.

3. **The reviewer's confirmation run on the final head is still owed.**
   PLAN.md (30 Nov 13:54) says so. The 50-sol "READY" verdict is on 1b6e70c,
   before ~2,600 changed server lines. It is the owner's gate, not a code fix.

### Can follow

4. **A grid round between batches refuses every market write at both sites
   with 503 `overloaded`.**
   - `writable()` (`world.js:2680-2688`) refuses when the next timer is a
     continuation. `chargePlanning` passes no thing, so the fence never
     applies.
   - Probe A: while a Jezero round was between batches, a Korolev `pay` and a
     Jezero gift accept were both refused `overloaded`.
   - This is correct for books: it is also why no elapsed interval can be
     lost between batches.
   - The client shows "SERVER BUSY". At the measured ~61 ms of batches per
     minute this is rare, but it is cross-site for no reason. Scope the
     refusal to the round's site.
5. **Storage grows with every link round.**
   - Probe D: about 575 bytes of row data per grid receipt (ledger 113 B,
     delivery 462 B), before indexes.
   - Worst case at Jezero: 424 links × 1,480 rounds ≈ 0.6 M receipts, about
     350 MB a sol. Twelve players with half their slots flowing: about
     50–100 MB a sol.
   - Round 1's finding 9, which was about redemptions, is fixed. This is the
     same growth through ordinary links.
   - Watch the DB size in the first week. Rolling up receipts older than 10
     sols (as was done for recharges) would bound it.
6. **Contract deadlines run through an outage.** `docs/WORLD.md` ("Storage and
   replay") says contract deadlines keep their dates across a `link_down`
   pause. A loan due during a server outage defaults at the restart, and the
   borrower had no chance to repay. I read this in the doc and did not run it.
   Shift `due` by the pause for loans.
7. **The rental deposit rule settles the money but not the room.** A returned
   bank that still holds the renter's energy forfeits the deposit
   (`market.js:337-344`). The renter's title still occupies the lessor's room
   until the renter redeems. The ruling is in MARKET.md and acceptable. A
   lessor who sets deposit 0 has no remedy; say so in the guide.
8. **Stale line.** `docs/WORLD.md` still ends "Landings, … and the market belong
   to later stages."

## Round 1 findings

| Seat / # | Finding | Status | Evidence |
| --- | --- | --- | --- |
| opus 1 | Plot gift moves only land | Fixed | `writes.js:70-83` uses `plotBundle(check)` and `setOwner` for each thing |
| opus 2 | Plot sold with a rented-out placement | Fixed | `assets.js:25-29` `placement_promised` on sale, gift and foreclosure |
| opus 3 | `shipping_J` / `landed_cost_J` published | Fixed | grep clean; my rehearsal: v2 design reads back v5 with neither field |
| opus 4 | Runbook stamped d1e5fb9 | Fixed | stamped d9383df/96710a1; e1797fe is the only later server change; my rerun agrees |
| opus 5 | No grid switch | Fixed | `ADF_GRID`, `_EXHIBIT`, `_PUBLIC_REACTORS` (`grid-config.js`) |
| opus 6 | Power orders not capped at 7 sols | Fixed | `delivery.js:9`, `MAX_POWER_J` 100 GJ; test at econ-grid:1032 |
| opus 7 | Machine par draws | Fixed (removed) | 2b72291; no `drawsAtPar` |
| opus 8 | Visitor lingers on host plot | Fixed differently | 2f7e47d: an unlawfully parked visitor no longer protects the host's ground (code read) |
| opus 9 | Ledger growth (redemptions) | Fixed for redemptions | 1 MJ minimum, coalesced, slot-capped. Growth through ordinary links remains (findings 2 and 5) |
| opus 10 | `books_error` procedure | Fixed | API.md step 8 |
| opus simplicity | Explicit kinds, one price basis, mJ books, rounding holds | Done | kinds `energy` / `energy_sell` / `grid_link` / `grid_redeem`; `price_basis: 'given'` only; no `rounding_J` or `legacy_t1` |
| opus simplicity | Trade-tape median and round-trip flags | Deliberately kept | owner's ruling; harmless |
| fable 1 | Landing switch off→on freezes world | Fixed | 329930a, 58a8517, 5807827; landing-switch tests pass in suite (not reproduced by me) |
| fable 2 | Evidence for old commit; no sim on head | Rehearsal fixed; sim open | finding 3 |
| fable 3 | Unlimited redemption rows | Fixed | `grid.js:118-145` (coalesce, `redemption_active`), slots 8 a ship (`grid.js:15,95,137`) |
| fable 4 | 1 J link holds an offer shut | Fixed | several links per offer; 1 MJ minimum (`grid.js:94`); idle link dropped after 3 able rounds (`grid.js:284-287`); test econ-grid:1010 |
| fable 5 | Returned rental bank full of renter energy | Fixed differently (deposit rule) | reason holds; see finding 7 |
| fable 6 | Agent cannot earn first joule | Fixed per PLAN | `redeem` tool exists; guide not read in full by me |
| fable 7 | One refused ship holds all | Fixed | 329930a; suite (not reproduced) |
| fable 8 | Shipping energy a number | Fixed | as opus 3 |
| fable 9 | Holdings not public | Fixed | `reads.js:248-260` takes an owner |
| fable 10 | Rent paid only at end | Deliberately not done; MARKET.md changed | spec now says "paid … when the thing comes back"; holds |
| fable 11 | Spots exhausted by cheap logins | Fixed | first ships before seconds (runbook decision 2) |
| fable 12 | Nothing audits live | Fixed, but degrades | finding 2 |
| fable 13 | `econ_charges` unbounded | Fixed | `recharges:` prune at 10 sols (`books.js:24`) |
| fable 14 | One failing link defers round | Fixed | `gridFailures` → stopped alone; test econ-grid:406 |
| fable 15 | Docs stale | Mostly fixed | ECONOMY status fixed; finding 8 |
| fable 16 | `ADF_DEV_PLACE` not checked | Fixed | runbook grep |
| fable 17 | Timing test | Fixed for that test; another remains | finding 1 |
| sol B1 | Empty bank cannot take self-funding sell | Fixed | `grid.js:96-99`, `powerInvoice` credit; test econ-grid:945; probe E |
| sol B2 | Owner change erases elapsed flow | Fixed | flush before change (`writes.js:77`, `market.js:116`); tests econ-grid:961 (both ends); probe E (gifts during flows) |
| sol B3 | Unbounded grid work | Fixed | 8 slots a ship, durable batches (`grid.js:339-415`), cut deferred past 4 links (`world.js:997`) |
| sol B4 | No browser grid | Fixed per screens | `sheet.js` LINK / PULL / slots; I did not run the UI |
| sol S1 | Live clock not step-deterministic | Deliberately not done, documented | WORLD.md "Storage and replay"; holds |
| sol S2 | Rounding across owners and invoices | Fixed | integer mJ, cumulative invoicing (`money.js`, `delivery.js:74-81`); test econ-grid:1054 |
| sol S3 | Rent accrual, rented fab, listed rover, plot gifts | Rent ruled; others fixed | 5634a21; `assets.js:30` skips promised machines |
| sol S4 | Mixed price basis; recommendations | Basis fixed; recommendations on use deliberately not done | embodied make-energy only; the reading of "spent on it" is defensible |
| sol S5 | Public holdings, pay minimum | Holdings fixed; 1 MJ pay minimum kept on purpose | |
| sol can-follow | Explicit kinds, drop legacy | Done | |

## The four questions

1. **Safe to deploy by the runbook?**
   - Yes. I repeated the first start on a copy of the 13:00 UTC backup
     through `rehearse.mjs first`, with production's environment:
     - first start answering in 1.07 s, second start 0.57 s;
     - three SIGKILLs while running, restarts 0.62–0.67 s, integrity ok and
       0 foreign-key problems every time;
     - PUBLIC and six reactors added; three legacy balances cleared;
       ships 5→15, designs 49→72;
     - 20 economy tables, all empty; the landing reserved at the close;
     - sessions, keys, cargo and manifest unchanged;
     - exhibit: 28 of 80 machines changed in 6 minutes, with exactly the 12
       expected stops.
   - I would block only on finding 1 (it trips step 1 as written).
2. **Does it do what MARKET.md says and nothing else?**
   - Yes, with the rulings now in the text: rent at return, priced per joule
     sent, no money needed first for a bank, the deposit rule.
   - Extras beyond the page are operational: link slots, minimum link and
     redemption sizes, offer caps, the books read, `books_error`.
3. **Rule integrity between players.**
   - Probe E: 8 seeds × 400 random actions among three players. Actions:
     bank and surplus sells and buys at 0–2.5 J/J, takes, redemptions,
     pays, cancels, and bank gifts accepted during live flows.
   - After every action: the audit was clean, no balance, available or
     spendable figure was below 0, and titles summed to 0 mJ.
   - I also ran a lessor redeeming out of the bank it rented out, then the
     rental's return. Deposit and rent were exact, and the audit was clean.
   - I found no money creation outside generation and reactor discharge.
4. **What I would delete.**
   - Little is left. The trade-tape median and round-trip flags are still
     extras.
   - `flush()`'s unbounded `fire` path (`grid.js:72-77`) could always go
     through the batched cut. The ≤4-link shortcut is a second code path for
     the same thing.

## What I verified myself
- `npm test` at d24eb7a: 468 tests, 466 pass, 1 skip, 1 load fail (finding 1;
  passes alone ×2).
- `rehearse.mjs first --observe-min 6` (numbers above).
- My own probes:
  - A: market writes between batches, cross-site;
  - B: rental with the lessor redeeming;
  - C: audit cost against ledger length;
  - D: bytes per receipt;
  - E: randomized economy.

## Not verified
- The rollback, player, window, grid, bad-ship and client phases at this head:
  I relied on the 96710a1 reports.
- The browser grid, the guide, real phones, systemd, the tunnel.
- Any multi-sol simulation at this head.
- The loan-during-outage path (finding 6), which I took from the doc.
