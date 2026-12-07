# Ad Futurum release review, round 3 · sol

**8/10 for release on the owner’s go. Satisfied with the empty-world cutover after correcting its verification instructions. Keep automatic landing gated on the three fixes below and the 9 December BRT rehearsal with the real holds.** Candidate `f5ce360`, production baseline `896216f`.

## Fix before release

- **Runbook, wording and verification.** The migration and paired rollback worked on the 12:00 BRT backup. Step 7 expects 20 economy tables. The exact checker reports **28**. The older grid numbers also predate the grouped invoices. Refresh the expected output from this commit and pin the rehearsal to the release SHA. Keep the paired DB/source/build rollback. Booting `896216f` on the migrated copy stopped seven excavators before the paired restore recovered the checked rows. `docs/API.md:1817,1917,2048`, `tools/deploy/check.mjs:30`.

## Fix before the landing

- **A transferred bank can still stay held after the meter recovers.** Force four write failures during a charge from a 10 MJ bank, gift the held bank, then have the recipient pay its 10 MJ to a third player before restarting. Two healthy boots left both the bank and rover at `books_error`. The recipient’s balance stayed at 0 because the recovery correctly rolls back a debit they can no longer cover. Reserve the frozen draw against the transferred stock, or defer voluntary transfers of held banks until the write succeeds. `server/world.js:1455,1481,2853,3628`, `server/econ/market.js:631`.
- **Restart can silently skip a sol’s meter check.** Finish one audit, add an unmatched generation row during the following sol, and restart 1 ms after its closing boundary before the job has run. The next audit says `clean` and the bad sol is never checked. Boot jumps to the next boundary and completion now checks only one sol of meter history. Persist the first due boundary, resume from the last completed one, and keep overdue meter windows pending until checked. `server/econ/books.js:30,37,84`.
- **Deposits still refund with renter energy in the bank.** The old 3.6 MJ case now forfeits the deposit. The shipped sub-1 MJ test explicitly refunds with **999,999,999 mJ** of renter stock left. The owner's rule is zero. After settling the return, compare the exact renter remainder with zero. `MARKET.md:65`, `server/econ/market.js:329`, `server/test/econ-grid.test.js:1573`.

## Can follow

- **Landing summary changes on restart.** Give a ship one valid and one unresolvable cargo design in the planner fixture. Inject a failure at `recordLanding` after the world transaction. The control records one kept piece. The reboot reports zero. Ship, plot, and the placed pieces still agree. Persist per-ship kept and unreachable details with each committed landing, and scope the summary to that window. `server/landing.js:866,883`, `server/account-store.js:356,427`.
- **The audit’s final comparison can block a turn as history grows.** Populate both title tables with 100,000 matching zero rows. The scheduled audit scanned zero ledger entries yet spent about 476 ms in one turn on this host. Old zero-title rows survive after plot ownership changes, and the public balances read also walks them before pagination. Retire zero rows in both stores and page the remaining comparisons. `server/econ/books.js:67,85`, `server/econ/book-store.js:50`, `server/econ/audit.js:324`, `server/econ/reads.js:116`.
- **Specification and UI.** The engine still omits ordinary work from recommended prices and shows no comparison next to power or socket prices. The API exposes the literal latest trade. The browser displays the filtered reference. Zero-priced power and sockets also fail client parsing. Use the literal price for display with the round-trip flag, accept finite zero, and implement or revise the quoted recommendation rule. Text should also state the 1 MJ pay minimum, immediate joule transfers, the eligible plot bundle, and the operating caps. The filtered reference and ten-sol median are extra market statistics. Plots themselves cannot be rented. The clarified bank pre-funding rule and rented fabricator’s movable output match the engine. `MARKET.md:33,42,48,60`, `server/econ/recommendation.js:12`, `server/econ/market.js:89,215,453`, `client/src/econ/api.js:149`, `client/src/econ/sheet.js:332,338,478`.
- **Simplification.** Remove the now-unreachable `GRID_CUT` request/scheduler path and its HTTP/MCP wrappers. The timed grid round and write fence are sufficient. Share plot transfer plumbing between sale and gift, including a position-indexed bundle lookup. The two implementations still walk every asset the owner has at that site. `server/world.js:1001`, `server/econ/routes.js:63,152`, `server/econ/assets.js:16`, `server/econ/market.js:111`, `server/econ/writes.js:75`.

## Round 2 dispositions

| Finding | Verdict on `f5ce360` |
| --- | --- |
| Interrupted landing | **Fixed differently.** The world commits the ship row with its plot. Six interruption/kill tests passed, including spare and full fields. The remaining window-summary issue is above. |
| Rented bank deposit | **Partially fixed.** Depleting 8 MJ of opening stock and adding 3.6 MJ of renter stock forfeits the deposit. The 1 MJ tolerance remains despite the zero-stock rule. |
| Later rental on listed plot | **Fixed.** Posting and taking the conflicting promise is fenced. The rental attempt returns `plot_promised` and the sale conveys the bank. Shipped coverage includes pledges. |
| Plot buyer without a landed ship | **Fixed.** A zero-price purchase gives its new owner posting and link slots immediately, using the production slot rule. |
| Large daily ledger | **Fixed differently.** A durable replay cursor completed 150,000 alternating pays after reopen, with the last verdict visible while scanning. The missed meter boundary and full final comparison are above. |
| Held thing changes owner | **Partially fixed.** Healthy restart after ordinary gift and rental return succeeds. Spending the held stock before retry still strands recovery. |
| Invoice millijoules | **Fixed differently.** A 1 J bank buy completes across three wires after the old sent limit would have stopped it. The 900 mJ/J split probe pays 18,000,008 vs 18,000,009 mJ because one additional mJ physically arrives in the unsplit wire. Title sums balance. Charging only for physical backing is sound. The high-price tail also caps the seller’s final payment at the booked reserve plus arrivals. `server/econ/delivery.js:76`, `server/econ/grid.js:244,281`. |

## Verified and limits

Node 24.21.0, exact export. Client build passed. Full suite rerun **497 passed, 1 skipped**, after the proxy-rate test failed once and passed alone. The site grid kept its scheduled round through intervening writes, bounded the live link count, and moved no extra title in my probes. With 424 live links, worst observed batch was 4.16 ms. I reproduced the restart and deposit findings in disposable SQLite fixtures.

On copies of the 30 November 12:00 BRT backup, confirmed first start (2.32 s), clean restart, three kills, paired rollback, signed-in HTTP/MCP, honest and untouched-hold closes, and one refused ship among two successful ones. The full home-charge rehearsal passed on all 119 plots across both sites. Its synchronous landing took 62.3 seconds under concurrent host load, so use the rehearsal to measure the actual December holds. First start preserved sessions, keys and existing ships, added ten ships and PUBLIC, cleared three placeholder balances, and reserved 9 December **22:21:13 BRT**. A bank and Pup both landed at 30%. Integrity and foreign keys passed.

The 26-hour grid rehearsal passed through two kills and the off/on switch. Three grouped receipts recorded 3,666.667 MJ sent, 3,300 MJ arrived and 366.667 MJ lost. Titles summed to zero exactly and balances stayed nonnegative. The public and offline audits both returned clean.

Verification covered disposable fixtures and copied backups. The live tree, systemd unit, tunnel, real phones and old-tab browser smoke remain unverified on this commit. The 9 December holds and the 30/50-sol simulation confirmation are outside this run.

[Suite](/srv/workspaces/personal/scratch/adf-market-data/council/sol3/suite-retry.log) · [Migration](/srv/workspaces/personal/scratch/adf-market-data/council/sol3/first.log) · [Rollback](/srv/workspaces/personal/scratch/adf-market-data/council/sol3/rollback.log) · [Landing](/srv/workspaces/personal/scratch/adf-market-data/council/sol3/home.log) · [Grid](/srv/workspaces/personal/scratch/adf-market-data/council/sol3/grid.log) · [Restart and ledger probes](/srv/workspaces/personal/scratch/adf-market-data/council/sol3/sol3-extra.log)
