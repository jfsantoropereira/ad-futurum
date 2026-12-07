# Council review, round 3: commit f5ce360 (member: fable)

Read and run from an export of f5ce360 in `adf-market-data/council/fable3/src`
(server code 767aa3b), never the working tree. Scripts are in
`.../fable3/scripts`, logs in `.../fable3/run`. I touched nothing in the repo
but this file, and nothing of live, staging or any service. Every database was
a copy of `adf-20261130T1500Z.db`. My servers ran on ports 4431 and 4432 and
are stopped. I have no memory of rounds 1 and 2 and read their six reports as
documents. I did not read the other seats' round 3 reports. While I worked,
main moved on to b3b17ea and the working tree had uncommitted changes in
`server/landing.js` and `server/account-store.js`; none of that is reviewed
here. From d5f330e I read only its one PLAN.md entry. Commit e8f4fda holds a
draft of this file taken before the player walk had finished (it has a
placeholder in "As a new player's agent"); this text is the final one.

## Verdict

**9 / 10 for "ready to deploy on the owner's go". Satisfied.**

- Every round 2 finding of mine is fixed, and I re-ran each one (table below).
- Sol's blocker is fixed. On my own server 30 ships over 12 logins landed once
  through a SIGKILL, with records equal to the world.
- I found no way to take another player's energy or money, no negative
  balance, no created money, and no books mismatch after a kill.
- Two things are left that I would act on, neither a blocker:
  1. the runbook's numbers and stamp are behind this commit (before the deploy,
     a text change);
  2. a pledged or listed plot can be stripped of its bank by a gift (before
     the landing, about four lines).
- What keeps it from a 10: those two, and the reviewer's 30-sol confirmation
  on 767aa3b, which PLAN.md (d5f330e) still lists as owed.

## Findings, ranked

### Blocker

None.

### Should fix before deploy

**1. The runbook is stamped for older code and one expected number is wrong.**
Text only; the deploy itself passed my repeat.

- `docs/API.md`, "Release: the economy": the first start, kills, soak, grid,
  rollback and client phases are stamped d9383df, 6a35106 and 96710a1, and it
  says "the server changes since are e1797fe ... and 6a35106 (the landing job
  only)". Eight server commits follow (2debd86 to 767aa3b, 1,100 lines added
  outside the tests: eight new tables, two triggers on `world_pauses`, hourly
  invoices, the resumable audit). The grid report's one change since is a
  reworded line, not a new run.
- "What the first start does" and step 7 both expect `economy tables 20`. At
  this commit `check.mjs` prints `economy tables 28` (`run/first.log`). An
  operator comparing step 7's list during the stop will see a mismatch.
- My repeat of the first start on a fresh 15:00 UTC copy with production's
  environment: answered in 0.80 s, every other `check.mjs` line as the runbook
  says, three SIGKILLs, integrity ok, 0 foreign-key problems.
- I also ran the runbook's grid phase at this commit (`rehearse.mjs grid`, a
  15:00 UTC copy, port 4433; `run/grid-phase.log`): it passed. Both kills
  audited clean, titles summed to 0 mJ, the same 3,667 MJ sent and 3,300 MJ
  received, the books read `clean` after the sol boundary, integrity ok. The
  ledger now has 3 rows where the runbook's text says 51.
- Smallest fix: change 20 to 28 in both places, restamp the phases at the
  commit to be deployed (first start and grid can cite runs like mine;
  rollback and client want one run each), and correct "51 ledger rows".

### Should fix before the landing (10 Dec 01:21 UTC)

**2. A placement on a pledged or listed plot can be given away, so a plot loan
is unsecured and a plot buyer can be handed bare land.** Reproduced
(`scripts/r3-probe.test.mjs` P5, P6).

- P6: Alice pledges her plot (a bank with 500 MJ on it) and Bob lends 300 MJ.
  Renting the bank out is refused `plot_promised`. Giving it to Mallory is
  accepted. At the due date Bob forecloses a bare plot; Alice and Mallory
  keep the bank, its 500 MJ and the 300 MJ. Books clean.
- P5: a plot listed with its bank for 400 MJ; the seller gives the bank away;
  the buyer's take succeeds, pays 400 MJ and gets land only.
- Cause: `give` checks only the thing's own promises
  (`server/econ/writes.js:116`). The guard added for sol's round 2 finding,
  `checkPlotPromise`, covers rent and loan (`market.js:210,285`), not gifts.
  The `checkGift` hook `give` and `accept` call is never supplied:
  `routes.js:45` passes `market.checkGift`, which `makeMarket` does not return.
- A machine can still be driven off a listed plot, and a bank can be drained
  before a sale; those are in the nature of "the plot with everything on it".
  A placement cannot move, so a lender reasonably counts on it.
- Smallest fix: in `give` and in `accept`, refuse `plot_promised` when the
  thing is a placement standing on a plot of the giver's that has a live sale,
  loan or gift (the query `plotPromise` already exists). Delete `checkGift`.

**3. The reviewer's 30-sol confirmation on 767aa3b is still owed** (PLAN.md at
d5f330e says so). The owner's gate, not a code fix. It is the only multi-sol
run of this code with players; my longest was three simulated sols of 26
pairs.

### Can follow

4. **`pay` lost its planning throttle.** It now calls `checkMarketWrite`
   in place of `chargePlanning` (`writes.js:103`), so the only brake is the
   HTTP limit. On my server 100 pays in 126 ms: 47 accepted, 53 refused
   `rate_limit`. Sustained that is 240 ledger rows a minute per account
   against about 60 before. The audit is resumable, so it costs disk only.
   Fix: debit planning when the payer holds a plot at the site, as
   `market.close` does (`market.js:398`).
5. **A take-and-cancel loop still writes a receipt each time** (P3: 60 takes
   and 60 cancels in two minutes, 58 ledger rows and receipts). Only the
   attacker's own link, nobody refused, books clean. Receipts roll up after
   ten sols; the ledger does not.
6. **Browser power forms still refuse a zero price** (`parseFloat(...) ||
   null`, `client/src/econ/sheet.js:332,338,478`). Sol's round 2 item. The API
   accepts zero.
7. **MARKET.md rule 8 against the engine.** The recommended price is still
   make-energy only (`recommendation.js` unchanged) and is not shown beside
   power prices. Round 1's ruling stands; the page still says "plus the energy
   spent on it on Mars since" and "beside every price". Wording.
8. **One landing window.** A refused or empty ship has no next window (PLAN,
   d5f330e: known). The runbook says such a ship "lands at the next window's
   close"; MARKET.md says "three ships in total". After 10 December a login
   that landed one ship cannot send its other two until a window is built.
   Wording now, a feature later.
9. **Runbook step 9 does not say to look for `unreached`.** A hold whose
   machine cannot reach a bank or hopper still lands, and the window's record
   lists it under `unreached`. The home check covers the first player's hold
   only. Add "no `unreached` in the window's record" to the 9 December
   expectations. Wording.
10. **MARKET.md at this commit says "none of the renter's energy left"; the
    code returns the deposit under 1 MJ** (`market.js:336`). The guide says
    1 MJ. I see b3b17ea changed the page after this commit. Wording.
11. **Polish.** `tools/landing/home-charge.mjs` counts a discharge as passed
    while the step is merely running, so the committed report shows `0Wh` on
    all 119 plots; with the test tightened to "the battery dropped", all 119
    still pass (below). A flow counts a server stop under a minute as elapsed
    time. Machine discharges still round the receipt
    (`Math.round(given × 0.9)`, `delivery.js:137`); grid receipts floor.
    PLAN.md at f5ce360 has no entry for the fixes after ff48bfa.

## Round 2 findings, each seat

Fixed = I ran it. Fixed (code) or (suite) = read, or covered by a test that
passes in my run of the suite.

| Seat, finding | Now | Evidence |
| --- | --- | --- |
| fable 1: any market write cuts the whole site's grid | Fixed | Round 2's F2 re-run, 53 owners: 120 `socket_set` in 120 s all answered at once; ledger +0 and receipts +0 (was 3,146); no other owner refused (was 120 of 120); slowest 6 ms (was 98). On my server with a live link: 30 `socket_set` in 30 s, 0 rows (was 30). Idle rounds count only scheduled rounds (`grid.js:356`). What is left is finding 5 |
| fable 2: sol audit `incomplete` after a sol | Fixed | Round 2's script, 26 pairs, three sols: boundary 2 checked 38,480 rows, `clean`, finished 21 s after the boundary; boundary 3 through seq 65,000, `clean`, 12 s. Read exactly at the boundary it shows the previous verdict with `ledger_progress` set |
| fable 3: a landed rover cannot reach its own bank | Fixed | My server, production environment, as each owner over MCP: on iohollow's old plot `[890,-3610,1010,-3490]` (east) and on a north, a west and a south plot the Pup's first `charge` ran from where it landed (4,586 to 5,244 Wh), then `discharge` ended `done` at 3,058 Wh (20%) and the bank rose. `discharge` as the very first command: `done` on an east and a north plot. A stricter copy of the home check: 119 of 119 plots at both sites, each discharge −3,389 Wh |
| fable 4: guide's first-joule recipe, silent tenths, night read, instructions | Fixed | Walk below. `go_to` gone from the recipe; the 45 MJ and 40.5 MJ sentences are in the guide and in `redeem`; `site_energy` gives `local_solar_hour` and the open sol; the instructions name money |
| fable 5, sol: a bought plot gives no slots | Fixed | My server: bia, with no ship landed, took a plot for 0 J, posted a power sale from its bank, was linked to, paid and redeemed |
| fable 6, opus 7: deposit all or nothing; own generation fills a rented bank | Fixed differently | The deposit goes by whose energy is in the bank, with 1 MJ of grace; the guide says a lessor with no deposit has no remedy. A renter's own generation still fills it (D2: 16.2 MJ in 30 min, deposit kept). The owner's rule in MARKET.md; holds |
| fable 7: plotless seller keeps title they cannot use | Fixed for pay | H: with no plot left, `pay` ok. Pulling needs a bank; by design. The guide still does not say a plot sale sells the energy in its banks |
| fable 8: a refused ship has no path back | Runbook line added | Its "next window" does not exist yet: finding 8 |
| fable 9: ECONOMY.md "every battery full" | Fixed | Line 173 says 30% |
| fable 10: receipts rounded up | Fixed | `grid.js:281` floors; the audit checks it (`audit.js:202`) |
| fable "delete": two grid switches, `wire_loss`, flush in `socket_set`, `migrateMoney`, `link` beside `links` | Done | Gone from `grid-config.js`, `money.js`, `market.js`, the client. Sockets as a table, doubled money fields and `price_basis` stay |
| opus 1: runbook stops on a second load-sensitive test | Fixed differently | The test pins its minute (`econ-api.test.js`). My full run at load 25: 498 tests, 497 pass, 1 skipped, 0 fail |
| opus 2, sol: audit never completes | Fixed | As fable 2 |
| opus 3: reviewer's confirmation on the head | Open | Finding 3 |
| opus 4: a round between batches refuses writes at both sites | Fixed (code) | `writable` takes the site (`world.js:2721-2733`). Not probed by me |
| opus 5: storage grows with every link round | Fixed | 416 live links, five quiet rounds: 0 ledger rows; invoices hourly, at a sol change or at closure (`grid-payments.js`); receipts older than ten sols rolled up after a clean audit |
| opus 6: deadlines run through an outage | Fixed (suite) | `pause.js` triggers; "a recorded pause extends live loans, offers, gifts and order deadlines" |
| opus 8: stale WORLD.md line | Fixed | Gone |
| sol blocker: interrupted landing records the wrong place | Fixed | The world writes the records in its own landing transaction (`world.js:3131`), and a ship with a plot and no record is recorded from the world (`landing.js:855-890`). Six cases in the suite. My server: killed 1.5 s after the landing time, 30 ships landed once after the restart, 0 record and world mismatches. My kill fell before the world's commit; the gap after it rests on the suite |
| sol: deposit refunded with the renter's energy left | Fixed | P1, sol's own case: opening stock 2 MJ, renter's 3.6 MJ, deposit of 30 MJ kept, books clean |
| sol: a later promise spoils a listed plot | Partly | Rent and pledge refused `plot_promised`. Gifts are not: finding 2 |
| sol: `books_error` hold permanent after a transfer | Fixed (suite) | `world.js:1431-1486`; world-owner tests. Not reproduced by me |
| sol: rules against engine | Mostly | Above nine tenths and the rented fabricator are in MARKET.md; `latest_trade_J` added; ECONOMY.md swept. Recommendation: finding 7 |
| sol: invoice tails depend on splits | Fixed (code) | Invoices are cumulative with a carried reserve (`delivery.js:76-92`); C2 re-run sums to 0 mJ |
| sol: browser forms | Open | Finding 6 |
| sol: trim duplicate paths | Partly | The singleton `link` is gone; the rest stays |

## What changed since d24eb7a, as new code

- **Interrupted landing, record in the world's transaction.** Sound as read
  and as run. `report.landed` lists every landing ever recorded, which is
  right while there is one window.
- **Resumable audit.** Sound. 512 rows a step from a stored cursor; a fault
  once found stays in every later verdict, which is the safe way round.
- **Hourly settlement.** Title moves every round (`store.js:179`); only the
  ledger row and receipt wait. So the buyer can never spend what is pending,
  and the audit adds pending invoices to the ledger. After a SIGKILL of my
  server in mid-link with one invoice pending, titles summed to 0 mJ and every
  owner's title equalled ledger plus pending. A player sees the balance move
  each minute and the receipt up to an hour later; the link's own `sent`,
  `received` and `paid` are in the orders book meanwhile.
- **Links settled only when touched.** Sound. A cancel, a change of owner and
  a lost slot settle the links at those things only. Round 2's E, H and C2
  pass; a plot sold 30 s into a flow wrote the receipt first (P8).
- **Rental deposit, slots by plot, receipts floored.** As the table. A third
  party the renter owes can pull the lessor's opening stock out of a rented
  bank; the renter then owes the lessor that title and the deposit returns
  (P1b). Balanced, and worth knowing.
- **Dated promises and a pause; `books_error` under the original owners.**
  Read, and the suite's tests pass. Not run by me beyond that.
- **Landing layout beside the bank.** Works for the first player's hold on
  every spot. The planner now holds its own copy of the engine's approach
  (`landing.js:169-184`), which can drift from `world-actions.js`.

## As a new player's agent

A new account by `/api/auth/signup` on my server, an agent key, one ship (a
bank, four arrays, a Pup), landed at the close on spot 11. It was night at
Jezero (`local_solar_hour` 23.4, now in the read).

- The recipe as written: `market_list` book `reactors`, book `orders` with
  `commodity:"power"`, then `machine_command` `charge` with the reactor's ID.
  That one command, the Pup's first, was accepted, drove about 610 m to
  public reactor 3 and charged from 4,459 to 13,759 Wh (90%). Round 2's
  failing `go_to` step is gone.
- Then `market_take({id, thing, to_fraction: 0.2})` on another player's bank
  buy order at 900 mJ/J, as the recipe says. The Pup drove 390 m to that bank
  and discharged to 20%: 37.995 MJ given, 34.196 MJ received, 34.196 MJ paid.
  Balance 1,769.040 to 1,803.236 MJ, title +34.196 MJ. The receipt was in
  book `deliveries`.
- The whole recipe took 47 minutes of real time with no step refused and no
  source read, through one SIGKILL of the server (the charge went on after
  the restart). In round 2 it failed at the first step.
- What a first agent still trips on is unchanged and small: `market_take`
  means five things by its fields, every money field comes twice (`J` and
  `mJ`), and `land_get` and `parcel_open` still speak of claims.

## The four questions

1. **Safe to deploy, and to land on 10 December?** Deploy: yes, by the
   runbook, on the owner's go. I would block on nothing; I would correct the
   runbook first (finding 1). Landing: yes. The landing job, the rover at its
   bank, the grid under abuse and the audit all held. I would want finding 2
   in before loans are taken against plots, and the reviewer's run reported.
2. **Does it do what MARKET.md says and nothing else?** Yes in substance. The
   differences are findings 7, 8 and 10, all wording. Beyond the page there
   are only bounds: 8 link slots and 16 postings a plot, 1 MJ minimums, 100 GJ
   and 7 sols an offer, idle links dropped after three rounds, hourly
   invoices, the ten-sol roll-up.
3. **Rule integrity between players.** Holds for money and energy. Not found:
   theft, a negative balance, created money, a books mismatch, another owner's
   write refused. Found: finding 2 (collateral and listings).
4. **What I would delete.**
   - `checkGift` (never supplied).
   - `ADF_GRID_EXHIBIT` and `ADF_GRID_PUBLIC_REACTORS` in
     `econ-grid.test.js:1260`; nothing reads them now.
   - The second read of `ADF_GRID` in `gridEnabled` (`grid.js:23`).
   - The old-rounding branches for grid receipts (`grid-payments.js:229`,
     `audit.js:204`) and `row.par` in `delivery-archive.js:66`: live has no
     receipt to migrate.
   - The planner's copy of the engine's approach; import it.
   - Still: sockets as their own table and tool, the doubled `J` and `mJ`
     fields, `price_basis: 'given'`.

## Verified myself

- `npm test` in the export at host load 25: 498 tests, 497 pass, 1 skipped,
  0 fail.
- First start on a fresh copy, `check.mjs` before and after, three SIGKILLs
  (`run/first.log`).
- Landing on the real server: 30 ships, a kill at the landing time, world
  against records (`run/landing.log`).
- Round 2's scripts against this commit: F2, the audit, A, B, B2, C, C2, D,
  D2, E, F, H (`run/attack*.log`, `run/audit3.log`).
- On my server over MCP and HTTP: charge and discharge at the home bank on
  four facings; 30 `socket_set` with a live link; 100 fast pays; the plotless
  buyer; a bank rental returned empty, a loan repaid, a gift, a socket; a
  SIGKILL in mid-link with the books checked by SQL (`run/live2.log`,
  `run/slots-live.log`, `run/mix.log`). At the end: 61 ledger rows, titles
  summing to 0 mJ, integrity ok, no deferred deadline, no `books_error`.
- The new player's walk over MCP (`run/novata.log`, `run/guide.txt`).
- The home check on all 119 spots with a stricter discharge test
  (`run/home.log`).
- The runbook's grid phase at this commit (`run/grid-phase.log`).
- New probes P1, P1b, P3, P5, P6, P7, P8 (`scripts/r3-probe.test.mjs`).

## Not verified

- The reviewer's 30-sol run on 767aa3b.
- A sol boundary on the real clock: my server was 5.4 hours from one. The
  audit's results are from the fixture and from the grid phase, whose world
  crosses the boundary on a simulated clock.
- A kill between the world's landing commit and the window's record, the
  pause triggers and the `books_error` recovery: the suite only.
- The cross-site write fence (opus 4): read only.
- The rollback and client phases of `rehearse.mjs` at this commit.
- The browser, a real phone, systemd, the tunnel, Korolev with a player on a
  real server (the home check covers its 66 spots on the simulated clock).
- Anything committed after f5ce360.
