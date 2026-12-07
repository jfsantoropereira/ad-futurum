# Council review, round 3: opus (Claude Opus 5.5)

Commit f5ce360 (server code 767aa3b), range d24eb7a..f5ce360. Read and run
from an export in `adf-market-data/council/opus3/src`, with node_modules
linked. Probes are in that export at `server/test/zz-opus3-*.probe.mjs`, and
logs are in `adf-market-data/council/opus3/run/`. This is the only file I wrote
in the repo. I did not touch live, staging, any unit, or the simulation now
running in `adf-market-data/sim10-*`. Rehearsals ran on a copy of
`adf-20261130T1500Z.db`.

## Verdict

**9/10 for "ready to deploy on the owner's go". Satisfied, once the runbook's
expected numbers are re-stamped for this head (finding 1).**

- Every round 2 finding from all three seats is fixed, fixed differently for a
  reason that holds, or deliberately left as a small client or polish item.
- I re-ran the first start and the grid day at this head. Both passed. The
  runbook still quotes the older run, and one of its expected lines no longer
  matches.
- I found no way to gain money or energy, no negative balance, and no books
  mismatch. Across 12 extra randomized runs the invariants held.
- One new code bug: the live audit counts the wrong table for one tolerance.
  It loosens a check and moves no money.

## Findings

### Blocker
None.

### Should fix before deploy

1. **The runbook's first-start numbers are from `d9383df`, and step 7 no
   longer matches this head.** (Runbook only; the code is fine.)
   - `docs/API.md` says the first start, kills and exhibit were run at
     `d9383df`, and grid, player and rollback at `96710a1`. Since then the
     economy's schema changed: hourly grid payments, the book journal, the
     delivery archive, and pre-release migrations removed.
   - My first start at f5ce360 passed:
     - first start answering after 2.66 s at load about 40; second start
       0.77 s;
     - three SIGKILLs, restarts after 1.87 to 2.04 s, integrity ok and 0
       foreign-key problems every time;
     - PUBLIC and six reactors added, three legacy balances cleared;
     - ships 5→15, designs 49→72, things 1449→1455;
     - books `pending` at both sites;
     - exhibit: 27 of 80 machines changed in 5 minutes, with exactly the 12
       expected stops.
   - However, `check.mjs` prints **`economy tables 28`**. Step 7 expects
     `economy tables 20`, and "What the first start does" item 2 says "20
     `econ_*` tables". An operator following step 7 will see a mismatch at
     the worst moment.
   - Smallest fix:
     - re-run `rehearse.mjs first` (and `grid`, `rollback`) at the final head;
     - re-stamp the commit line, the table count and the timings;
     - in step 2, add "stop if `economy tables` is not 0". The removed
       migrations mean an old-schema `econ_*` table would now fail the start.

### Should fix before the landing (10 Dec)

2. **The live sol audit reads charge legs where it means discharge legs.**
   - `server/econ/store.js:292-293`: the sol-windowed branch of
     `dischargeLegs` selects from `econ_charge_legs`. The unwindowed branch
     correctly reads `econ_discharge_legs`.
   - The live books job (`books.js` → `auditEconomy({fromSol, untilSol})`)
     uses the windowed branch. That count sets the `deposit_efficiency`
     tolerance (`audit.js:310-318`).
   - Probe `zz-opus3-legs.probe.mjs`: three discharge legs in sol 10. The
     unwindowed read returns count 3; the windowed read returns 1, the
     charge-leg count.
   - Effect: while the exhibit charges all day, the tolerance is far too
     loose, so the check is masked rather than raising false alarms. On a sol
     with more discharges than charges it would be too tight. No money moves
     either way.
   - Fix: change the table name to `econ_discharge_legs`, and add a windowed
     audit test with discharges.
3. **The reviewer's 30-sol confirmation on this head is still owed.** It is
   running now (`sim10-U1`/`U2`, started 15:41 UTC). Its first sol reported
   `audit 0, crashes 0`, with the worst step at 2,724 ms at load about 40.
   This is the owner's gate, not a code fix. Read the worst-step figure when
   the run ends.

### Can follow

4. **`pay` lost its planning charge.**
   - `writes.js:100-105` replaced `sameSite` + `chargePlanning` with
     `checkMarketWrite`. A payer now needs no plot. That is right for Fable's
     plotless seller.
   - The only brake is now `worldWrite`, at 240 a minute per account. Two
     accounts can ping-pong 1 MJ at about 4 ledger rows a second (around
     40 MB a day).
   - Fix: charge planning when the payer holds a plot at the site, as
     `market_close` already does (`market.js:398-399`).
5. **The landing job is synchronous.**
   - In the home rehearsal, 119 ships were planned and landed in one
     `job.run()` call in 43.1 s (41.2 s before the layout fix, so this is not
     new).
   - At the close, the server stalls about 0.35 s per loaded ship.
   - Add a line to runbook step 8: "at 01:21 the site may not answer for up
     to N s".
6. **`landing_windows.report.landed` lists every landing ever**
   (`landing.js`, `already = store.landings()`). For a later window, its
   record will name earlier windows' ships. Polish. Filter `already` by this
   window's time.
7. **Browser power and socket forms still refuse a zero price**
   (`client/src/econ/sheet.js:332,338,478`, `parseFloat(...) || null`). This
   is Sol's can-follow item. Polish.

## Round 2 findings

| Seat / # | Finding | Status | Evidence |
| --- | --- | --- | --- |
| opus 1 | Runbook trips on the read-limit test | Fixed differently | `econ-api.test.js:142` pins a fresh minute (mocked `Date.now`); passed in my full run at load 40–68 |
| opus 2 | Sol audit replays the whole ledger | Fixed | Journal cursor and windowed checks (`books.js`, `book-store.js`); tests "resume the ledger cursor after reopen" and "exhausted turn budget" pass. New bug in the window: finding 2 |
| opus 3 | 30-sol confirmation on head | Open (running) | Finding 3 |
| opus 4 | Grid continuation refuses both sites | Fixed | `world.js` `writable(..., site)`; test "a Jezero grid continuation fences Jezero payments only" |
| opus 5 | Storage per link round | Fixed | Hourly invoices (`grid-payments.js`); my grid rehearsal: 3 ledger rows for the same day that wrote 51 at `96710a1`; receipt rollup after 10 sols |
| opus 6 | Deadlines run through an outage | Fixed | `econ/pause.js` triggers move offers, loans, rent (`paused_ms`) and gifts; test "a recorded pause extends live loans…" |
| opus 7 | Deposit 0 has no remedy | Fixed (guide) | `routes.js` rent paragraph |
| opus 8 | Stale WORLD.md line | Fixed | grep clean |
| fable 1 | Any write cuts the whole grid | Fixed | `socket_set`, take and redeem no longer cut (`enroll`); cancel and owner change settle only the touched links (`settle`, `settleAssets`); idle counted on scheduled rounds only; tests at econ-grid 1194, 1516, 1548 |
| fable 2 | Audit goes `incomplete` | Fixed | As opus 2 |
| fable 3 | Rover cannot reach its bank on east-facing plots | Fixed | Layout d9a02aa (119/119 in `home-report.txt`), and the engine aims at a clear port (767aa3b, test in `world-public`); `landing-home` test passes |
| fable 4 | First-joule recipe, the lost tenth, solar time | Fixed | `go_to` removed, the 50 → 45 → 40.5 MJ sentences, `local_solar_hour`, money line in the MCP instructions; asserted in `econ-api.test.js` |
| fable 5 | Bought plot gives no slots | Fixed | `plotCount` from `world_parcels`; `reconcilePlots` drops the newest excess links on sale |
| fable 6 | Deposit on 1 mJ | Fixed differently | Threshold is 1 MJ of the renter's energy, over a tracked opening stock (`rentalBankFlow`); test at econ-grid 1573 |
| fable 7 | Plotless seller's title stranded | Fixed | `pay` needs only the recipient's plot (finding 4 is the side effect) |
| fable 8 | Refused ship has no path back | Fixed (runbook) | Step 8: it lands at the next close; what to tell the player |
| fable 9 | "every battery full" | Fixed | grep clean |
| fable 10 | Receipt rounds up | Fixed | `Math.floor` (`grid.js:285`); test "a grid bank floors its received millijoules" |
| fable deletes | Two switches, `wire_loss`, socket flush, `migrateMoney`, `link` beside `links` | Done | `price_basis: 'given'` and the doubled J/mJ fields remain |
| sol blocker | Interrupted landing recorded wrongly | Fixed | Record written inside the world's transaction (`landShips({record})`); otherwise recovered from `world_parcels` and `site_events`; six failure and kill cases pass |
| sol | Rental deposit with the lessor drawing | Fixed | `opening_mJ`/`renter_mJ` tally; tests at econ-grid 1269 and 1339 |
| sol | Listed plot spoiled by a later rental or pledge | Fixed | `plotPromise` on rent and loan posts and takes; test "a plot promise blocks…". My probe: a placement gift after listing is allowed, and the sale withdraws it (`not_found` on accept), which is harmless |
| sol | Bought plot has zero slots | Fixed | As fable 5 |
| sol | Audit never completes | Fixed | As opus 2 |
| sol | `books_error` hold made permanent by a transfer | Fixed | Retried under the original owners with `bank_recovery` moves; tests "a held bank recovers its charge under the old owners after a gift / rental return" |
| sol | Rules versus engine | Fixed; one item deliberately not done | MARKET.md says what a price above 0.9 locks and that a rented fab builds machines; `latest_trade_J` beside `last_trade_J`. Recommendations excluding Mars work: not done, and the reading holds |
| sol can-follow | Invoice tails | Fixed | Cumulative `paid_mJ`/`reserve_mJ` (`delivery.js powerInvoice`); tests at econ-grid 1078 and 1289 |
| sol can-follow | Browser zero price, slot counter | Partly | Counter reads `taker_id`; zero price still refused (finding 7) |
| sol can-follow | Legacy singleton link | Fixed | Removed from server and client |

## The four questions

1. **Safe to deploy by the runbook, and to land on 10 Dec?**
   - Deploy: yes. At this head the first start, kills, exhibit, grid day,
     redemption and switch all pass on a 15:00 UTC copy. I would block only
     on step 7's stale `economy tables 20` (finding 1), because it makes the
     runbook wrong rather than the code.
   - Landing: yes. The interrupted-landing and home-charge fixes are in and
     tested.
   - I want finding 2 and the finished 30-sol run before 10 December.
2. **Does it do what MARKET.md says and nothing else?** Yes.
   - New since round 2 and beyond the page: hourly invoicing of grid links
     (title moves every round; only the ledger row waits), the 1 MJ deposit
     threshold, and pause extensions.
   - All are bookkeeping. None changes a rule between players.
3. **Rule integrity between players.**
   - The suite's two randomized tests held under 6 extra seeds each (3,900
     actions): audit clean and balances at or above 0 after every action.
     Seed 222 of the market test failed only its own coverage count (one kind
     ran 15 times, and the test wants at least 20).
   - Grid rehearsal at head:
     - titles summed to 0 mJ;
     - the final balances were identical to the `96710a1` report (6.6968 and
       3.2135 GJ);
     - audits were clean after two SIGKILLs mid-flow;
     - the redemption asked twice returned one row;
     - meter: 3,666.7 MJ sent, 3,300 MJ arrived.
   - Nothing found that lets one player take another's energy, money or
     things.
4. **What I would delete.**
   - The dead `checkGift` hook. `market.checkGift` has been undefined since
     7e467d7, so `writes.js:74,118` call nothing.
   - `price_basis: 'given'`, a constant.
   - The doubled `_J`/`_mJ` money fields.
   - Once the world always records landings in its own transaction, the
     "world without `record`" branch in `landing.run`, keeping only the
     recovery from `world_parcels`.

## What I verified myself
- `npm test` at f5ce360: **498 tests, 497 pass, 1 skipped, 0 fail**, at load
  average 40–68.
- `rehearse.mjs first --observe-min 5` and `rehearse.mjs grid` at f5ce360, on
  a copy of `adf-20261130T1500Z.db` (`run/first.out`, export
  `data/deploy/*-report.txt`).
- `check.mjs` on the migrated copy (`economy tables 28`).
- Probes:
  - the windowed discharge-leg read (finding 2);
  - a placement gift on a listed plot;
  - 12 extra seeds of the randomized tests (`run/seeds.log`).
- Code read across the whole diff for each item in the brief.

## Not verified
- The rollback, player, window, bad-ship, home and client phases at this head.
  I relied on the reports at `96710a1`, `6a35106` and `d9a02aa`. 767aa3b is
  covered by its test only.
- Sol's exact `books_error` injection, re-run. I relied on the suite's
  retitle and recovery tests.
- The 30-sol simulation's outcome (still running), the browser, phones,
  systemd and the tunnel.
