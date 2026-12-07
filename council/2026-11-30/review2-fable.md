# Council review, round 2: commit d24eb7a (member: fable)

Read and run from an export of d24eb7a in `adf-market-data/council/fable2/src`
(never the working tree). Scripts are in `.../fable2/scripts`, logs in
`.../fable2/run`. Nothing in the repo, the live folder, staging or any service
was touched; every server database was a copy of `adf-20261130T1300Z.db`. My
own servers ran on ports 4411 and 4412 and are stopped. I have no memory of
round 1 and read its three reports as documents. I did not read the other
seats' round 2 reports.

## Verdict

**8 / 10 for "ready to deploy on the owner's go". Satisfied for the deploy;
three small fixes wanted before the landing.**

- Deploy by the runbook: safe. Nothing blocks it. Nobody has a plot on deploy
  day, so no economy write can succeed before 10 December.
- Rule integrity: I found no way to take another player's energy, money or
  things, no negative balance, no money created, and no books mismatch after a
  kill. Titles summed to 0 mJ in every run.
- Every round 1 blocker and landing finding I re-ran is fixed (table below).
- Three new findings, all reachable only after ships land, none a loss of
  anyone's money:
  1. one account can force a settlement cut of a whole site's grid about once
     a second (receipts and ledger rows multiply, other players get 503s);
  2. the sol audit reads the whole ledger each time and runs out of its 100 ms
     after about one sol of ordinary trading, so the books read says
     `incomplete` from then on;
  3. on plots facing one way (two of my three, perhaps 21 of Jezero's 53), a
     rover cannot be sent to its own bank from where the landing puts it
     (`no_path`) until it is moved. Reproduced on one plot, four times.
- A first-time agent can now work the economy from the guide, but the
  "first joule" recipe as written fails, and two defaults quietly lose 10% each.

What makes it a 9: findings 1, 2 and 3 fixed, the guide lines of finding 4,
and the reviewer's 30-sol confirmation on this head, which PLAN.md still lists
as owed.

## Findings, ranked

### Blocker

None.

### Should fix before deploy

None. (The fixes below can ride a second deploy before 10 December; landing
stays armed by the first.)

### Should fix before the landing (10 Dec 01:21 UTC)

**1. Any market write cuts the whole site's grid, so one account can settle
every link about once a second.** Reproduced.

- `grid.flush` settles every link at the site before a link take, a
  cancel, a redemption, `socket_set`, a gift, a sale, a rental
  (`server/econ/grid.js:72-77`; `market.js:261,284,414,467`). Each cut writes
  one ledger row and one receipt per link that moved energy. The only brake is
  the planning throttle, about one write a second per plot.
- `scripts/r2-attack2.test.mjs` F2, a full Jezero (53 owners, 424 links),
  one owner calling `socket_set` on its own bank once a second for two minutes:
  120 cuts, 3,146 ledger rows and receipts against 26 per ordinary round
  (60 times the quiet rate), 680 bytes a receipt, slowest cut 98 ms. Every
  other owner's market write issued while a cut was pending was refused
  `overloaded` (120 of 120). Extrapolated, not measured: 2.3 M receipts and
  1.5 GB a day from one account.
- F in `r2-attack.test.mjs`, 12 links: 1,896 rows in five minutes against 60.
- On the real server over MCP, one live link: one receipt in a quiet minute,
  then 30 `socket_set` calls in 30 s were all accepted and wrote 30 more.
- A forced cut also counts as a round for the idle rule
  (`grid.js:284-287`), so three writes in three seconds drop a link whose
  taker's end was busy for those seconds.
- It costs the attacker nothing and creates no money. With five players it is
  a nuisance; at a full site a handful of accounts can keep the market
  answering 503.
- Smallest fix: `socket_set`, a link take and a redemption stop cutting (a new
  link already waits for the next round: `grid.js:188`); the writes that must
  settle first (cancel, change of owner) may force one cut per site every ten
  seconds and are refused `overloaded` with a retry time otherwise; only
  scheduled rounds count toward `idle_rounds`. Later: one receipt row per link
  per sol.

**2. The sol-boundary audit goes `incomplete` after about one sol of trading
and stays there.** Reproduced.

- `books.fire` calls `auditEconomy` with no mark, so it rereads every meter,
  ledger and receipt row of the site inside a 100 ms budget
  (`server/econ/books.js:28-38`).
- `scripts/r2-audit.test.mjs`: 26 pairs each keeping one 2 MJ sale going, no
  attacker. First boundary: 104 ledger rows, `clean`, 2.9 ms. Second boundary:
  38,584 ledger rows, `incomplete`, `audit_budget`, 100.5 ms after 40,448 rows.
  The host was busy (load 10 to 26); a quiet host moves the day, not the
  outcome. Smaller runs: 4,173 rows 54 ms, 6,112 rows 74 ms.
- The runbook makes this read the one daily check after the deploy and says
  `incomplete` is to be reported. It will say so within days of the landing,
  with nothing wrong, and from then on nothing audits live.
- Smallest fix: audit from the last clean boundary (`markEconomy` and `since`
  already exist), or check the closed sol only and carry the totals. Finding 1
  makes it arrive sooner.

**3. From where it lands, a rover cannot be sent to its own bank on plots
facing one way: two of my three.** Reproduced on the real server, four times
out of four.

- iohollow's plot `[890,-3610,1010,-3490]`: Starship at `[996,-3550]`, bank at
  `[1005,-3537]`, Pup landed at `[1006,-3562]`, 25 m from the bank with the
  ship beside the straight line. As that player over MCP, the Pup's first
  command ever, `discharge` to its own bank, stopped `no_path`. So did
  `charge` from the bank, twice, and a `discharge` after I drove it away and
  back onto the same point.
- From the same point `go_to [1010,-3542]` is accepted, and that is where the
  Pup later stood to charge. Points nearer the ship (`[1008,-3545]`,
  `[1009,-3550]`) are refused. From `[1006,-3570]`, eight metres south, both
  `charge` and `discharge` planned at once and ran (bank +2.29 MJ). So a way
  exists and the approach search of `charge` and `discharge` does not find it
  from the landing position.
- CenatoPork's plot is the same layout turned a quarter turn (Pup at ship
  −12, −10; bank at ship +13, −9), and its Pup charged from its bank from
  where it stood. So the fault follows the plot's facing. Novata's plot
  faces as iohollow's does; her Pup was away, so I did not run it there.
- By the facing rule (`layoutPlot`, the edge nearest the reactors' middle),
  about 21 of Jezero's 53 spots and 25 of Korolev's 66 face the failing way.
  That count is my estimate from the spot files, and I did not test the two
  other facings.
- This is the first thing a landed player does, and the stop code reads "no
  route exists". Without a recharge a machine sleeps in about a sol and a
  half. Nobody's money is at risk, and a `go_to` beside the bank works around
  it if the player thinks of it.
- The rehearsals drove machines off their plots and to the reactors; I found
  none that charged at the plot's own bank from the landing position.
- Smallest fix: land the machines a few metres further from the ship, or let
  the approach try the bank's other sides from that start. Add "each landed
  machine charges at its plot's bank from where it stands", for each of the
  four facings, to `tools/landing/rehearse-world.mjs`.

**4. The guide's "first joule" route fails as written, and two defaults lose
money without saying so.** From my walk as a new signed-up player (below).

- "Drive your rover near the reactor with `go_to`, then `charge`": a point
  14 m and one 42 m from public reactor 2 both stopped `no_path`. A public
  reactor has a 200 m keep-out; `charge` drives there itself. The line that
  says so is 549 of the guide, 540 lines after the recipe. Fix: delete the
  `go_to` step from the recipe.
- Selling 50 MJ from my bank at 900 mJ/J gave 45 MJ of title; pulling that
  45 MJ back gave 40.5 MJ. Start 1,769.04 MJ, end 1,759.54 MJ. Nothing in the
  guide or in `redeem`'s description says a stored joule sold under 1,000 is
  sold at a loss, or that a pull into a bank arrives at nine tenths while
  title already spends at par. Fix: two sentences.
- At night `site_energy({site, owner})` answers `sols: []` for a player with
  four arrays and no tool gives the local solar time. Fix: one field.
- The server's instructions still open with "Start with guide for the design
  format" and never mention money (round 1, finding 6). The guide's first
  section is now the market, so this costs little.

### Can follow

5. **A plot held without a ship landed at that site gives no slots.** Link
   slots are `8 × landings at the site` and posting slots `16 × landings`
   (`server/econ/market.js:38-46`); plots count only under `ADF_DEV_PLACE`. A
   login that gets a plot by a sale or a foreclosure and has no landing there
   can never link, redeem or post. Read in the code; on my server a login
   with no landing was refused `offer_limit` before any other check. It needs
   a plot sold for 0 J to reach, so it is rare. Count plots, as the dev path
   does.
6. **A rented bank's deposit is all or nothing on one millijoule**
   (`market.js:337-339`), and a renter's own generation fills the rented bank
   with no order from her: 16.2 MJ in 30 minutes, deposit of 30 MJ kept
   (`r2-attack.test.mjs` D2). It is what MARKET.md says. Nothing moves energy
   between one's own banks (`self_transfer`), so I see no way for a renter
   with a reactor to return a bank empty. The guide has one sentence on it.
7. **A player who sells their only plot keeps title they cannot pay or pull**
   (`no_plot`; H in `r2-attack2.test.mjs`). By the code they can still buy a
   plot with it; not run.
   Selling a plot also sells the energy in its banks for the plot's price; the
   guide could say so.
8. **A refused ship has no path back.** It stays in transit with its reason in
   the window's record; nothing lands it later. Runbook line wanted: what the
   operator does for that player.
9. **docs/ECONOMY.md line 161** still says ships land "with every battery
   full".
10. **`received = Math.round(sent × 0.9)`** can round up by at most 0.5 mJ a
    transfer (`grid.js:230`). With finding 1 that is under a joule a day per
    link. Floor it.

## Round 1 findings, each seat

Fixed = I ran it. Fixed (code) or (suite) = read, or covered by a test that
passes in my run of the suite.

| Seat, finding | Now | Evidence |
| --- | --- | --- |
| fable 1: landing switch off then on freezes the world | Fixed | `scripts/r2-landing.mjs`: time reserved, switch off across the close for 75 s, on again: reserved again a minute on, 3 ships landed, exhibit kept running (119 events in 150 s), a further restart landed nothing twice |
| fable 2: runbook evidence for an old commit, no simulation on head | Mostly | Runbook stamped d9383df and 96710a1 with e1797fe the only server change since; the 30-sol confirmation on this head is still owed (PLAN.md's own words) |
| fable 3: unlimited redemption rows | Fixed | A: 4,000 attempts, 2,000 refused `redemption_too_small`, never more than 1 row open, 0 ledger rows, next round 3.4 ms |
| fable 4: one-joule link holds an offer shut | Fixed | B2: 1 J refused `link_too_small`; a 20 MJ link into a full bank did not stop Bob's link and was dropped after 3 rounds, hold released; same on a buy order |
| fable 5: rental bank left full of the renter's energy | Fixed differently (owner's ruling: the deposit) | D: bank returned with 120 MJ, rent 1 MJ and deposit 30 MJ paid to the lessor, lessor owes the 120 MJ, all balances ≥ 0, audit clean. The room stays taken until a creditor pulls; see finding 6 |
| fable 6: a new agent cannot work the economy | Mostly fixed | Market section first, `redeem` its own tool, book `reactors`, `into` the one name; what remains is finding 4 |
| fable 7: one refused ship stops every landing | Fixed | Same run: bia#1 refused `landing_occupied` and left in transit, the other three landed |
| fable 8, opus 3, sol: shipping energy is a number | Fixed | No `shipping_J` or `landed_cost_J` in `shared`, `server`, `client`; staging design read has neither |
| fable 9, sol: holdings not public | Fixed | Staging, signed out: `/api/sites/jezero/holdings?owner=<id>` answers; without `owner` it asks for a sign-in |
| fable 10, sol: rent not paid as time passes | Not done, on purpose | MARKET.md now says rent is paid when the thing comes back. The reason holds: the page and the code agree |
| fable 11: plots exhausted by one login's three ships | Fixed (code) | `planLanding` ranks first ships before seconds (`landing.js:530-542`); in my run CenatoPork's ship 2, its first with cargo, took spot 1 |
| fable 12: nothing audits live | Fixed differently, and not for long | Sol-boundary audit and a public books read exist; finding 2 |
| fable 13: `econ_charges` grows | Fixed (code) | `pruneRecharges` rolls rows older than 10 sols into an archive, 256 a turn |
| fable 14: one failing link defers the whole round | Fixed (suite) | "a failing link rolls back its attempted payment, stops, and does not delay another link" |
| fable 15: docs disagree with code | Mostly | `setParcelOwner` text corrected; one stale line (finding 9) |
| fable 16: runbook does not check `ADF_DEV_PLACE` | Fixed | Steps 6 and the environment table |
| fable 17: a timing-dependent test | Fixed here | 468 tests, 467 pass, 1 skipped, 0 fail at load 11; the runbook names one other load-sensitive test |
| opus 1: plot gift strands the giver's things | Fixed | H: the gift carried the bank; a giver who owes is refused `insufficient_balance` |
| opus 2: plot sold with a placement rented out | Fixed | H: sell, give and pledge all refused `placement_promised` |
| opus 4: runbook not for this commit | Fixed | As fable 2 |
| opus 5: no switch for the grid | Fixed (suite) | `ADF_GRID=off` settles and closes; test "settles then closes power offers when restarted off" |
| opus 6: power orders had no 7-sol limit | Fixed (suite, code) | `orderExpiry`, 100 GJ cap |
| opus 7: machine par draws | Fixed (code) | Removed from `world-power.js` and `wallet.js` |
| opus 8: a visitor can linger | Fixed (suite) | "a finished socket visitor stays put without holding up cuts, piles or fabrication" and the landing-plot test; not run by me beyond the suite |
| opus 9: ledger growth rate-limited, not bounded | Open in a new form | Redemptions are coalesced; finding 1 is a faster route to the same growth |
| opus 10: `books_error` needs a person | Fixed | Runbook step 8 |
| sol B1: an empty bank cannot take a self-funding sale | Fixed | C: with 0 J, a take at 900 mJ/J worked; at 2,000 and a buy at 901 were refused `insufficient_balance` |
| sol B2: a change of owner erases elapsed flow | Fixed | E: gift of the destination and sale of the source plot 30 s into a flow each wrote the receipt first; audit clean |
| sol B3: one creditor grows a synchronous round | Fixed | A, and B: 424 links, a round in 81 turns and 44 ms in all |
| sol B4: no grid market in the browser | Fixed (code) | LINK, MY POWER LINKS, PULL in `client/src/econ/sheet.js`; `/api/redeem` is in staging's bundle. Not driven by me |
| sol: live clock not step-deterministic | Documented, not changed | docs/WORLD.md "Storage and replay" states the guarantee. The reason holds for a live server |
| sol: rounding not conserved | Fixed | C2: titles −99,999,999,999 and +99,999,999,999 mJ, sum 0; cumulative invoice test in the suite |
| sol: rented fabricator cannot build | Fixed (suite) | "a rented fabricator takes soil and builds a machine that can leave the lessor's plot"; structures refused |
| sol: a listed rover makes a listed plot untakeable | Fixed | H: the plot sold, the listed rover stayed its seller's with its offer open |
| sol: price basis mixed | Fixed | One basis, per joule sent, in MARKET.md, the tools and the receipts |
| sol, opus: explicit market kinds | Fixed (code) | Nine kinds in the table's CHECK |
| sol, opus: tape extras (median, round trips) | Not done, on purpose | Lead's ruling; harmless |

## New code since 1b6e70c

- **Books in millijoules, cumulative invoicing.** Sound. Sums exact in every
  run; the debtor of a zero-money purchase is left 1 mJ in credit, never in
  debit.
- **Self-funding purchases, both sides.** Sound. A buyer who owes everything
  it holds could not pay, give the bank or give the plot (C); on the real
  server a debtor's plot offered for 0 J could not be taken
  (`insufficient_balance`). Renting the bank out moved the debt with the
  energy and brought it back (C2). A free socket and a free power sale posted
  but moved nothing.
- **Several links per offer, slots, idle links.** Sound apart from finding 1's
  effect on the idle count, and finding 5.
- **The grid round in batches.** 424 links: 81 turns, 44 ms. Six SIGKILLs of
  the real server while links opened and cuts were forced
  (`scripts/r2-kill.mjs`): after each, titles summed to 0, the ledger matched
  the titles for every owner, no receipt twice, no orphan hold, 335 MJ sent
  and 301.5 MJ received in meter and receipts alike. The kills mostly fell
  between settlements, so the kill inside a batch rests on the suite's test.
- **`redeem`.** Works; repeats return the same row; closes when it cannot
  move. It is title per owner, not per pair: a creditor pulls from any
  debtor's bank.
- **Plot bundles, visitors, rented fabricator, par draws removed, shipping
  energy removed.** As the table.
- **Books read and audit.** Finding 2.
- **Landing.** As the table. The world also releases a landing hold after a
  minute if the job never applies it.

## As a player's agent

On my server: a new account by `/api/auth/signup`, an agent key, one ship
(bank, four arrays, a Pup) landed at the close. 46 tools; the guide is 93 kB
and now opens with the market.

- **What I own: yes, from the guide alone.** `land_get({})`,
  `machines_list({})`, `market_list({site, book:"holdings"})`,
  `balance_get({owner:"me"})`: one plot, a bank at 1,769.04 MJ (30%), four
  arrays, a Pup, the Starship.
- **Sell power over the grid: yes.** `market_post` energy_sell, the other
  player's `market_take` with `into`; 50 MJ moved at the next round and the
  receipt was in book `deliveries`. I guessed `expires` (Unix ms; the guide's
  example does not say) and got it right from the tool's schema.
- **Pull what I am owed: yes**, `redeem`, settled within a round.
- **Earn a joule: yes, 11.3 MJ, but not by the recipe as written.** It was
  night at Jezero, so generation showed nothing. The recipe's `go_to` beside
  the reactor stopped `no_path` twice (finding 4). `charge` alone drove the
  Pup 1,000 m to public reactor 2 and charged it (2.4 kWh in about five
  minutes). `market_take({id, thing, to_fraction: 0.2})` on another player's
  bank buy order at 900 mJ/J then drove it 1,100 m and discharged: 12.57 MJ
  given, 11.32 MJ received, 11.32 MJ paid, balance 1,759.54 to 1,770.86 MJ.
  The whole trip took 53 minutes of real time, through six kills of the
  server.
- **Charge at home: only after moving the rover**, tried on iohollow's plot
  (finding 3).
- What a first agent gets wrong: findings 3 and 4; `market_take` still means
  five things by which fields are present; every money field comes twice
  (`J` and `mJ`); `land_get` and `parcel_open` still speak of claims.
- I read source for two things only: the reactor's 200 m keep-out and the
  local solar time.

## The four questions

1. **Safe to deploy, and to land on 10 December?** Deploy: yes, by the
   runbook, on the owner's go; I would block on nothing. My first start on a
   fresh 13:00 UTC copy answered in 0.64 s, `check.mjs` printed the runbook's
   lines exactly, and three SIGKILLs changed nothing (`run/first.log`).
   Landing: the landing itself is now robust. I would want findings 1, 2 and
   3 in before it, and the guide lines of finding 4. If they are not in,
   landing is still safe for players' money. The cost is rovers that will not
   go to their own bank on some plots, a daily check that reads `incomplete`,
   and a nuisance open to anyone who looks for it.
2. **Does it do what MARKET.md says and nothing else?** Yes in substance, and
   the page now matches on rent, price basis, self-funding and the deposit.
   Beyond the page, all bounds: 8 link slots and 16 postings a ship, 1 MJ
   minimum link, payment and redemption, 100 GJ and 7 sols an offer, idle
   links dropped after three rounds. Two switches can contradict the page
   (below).
3. **Rule integrity between players.** Holds. Not found: theft, a negative
   balance, created money, a stalled landing, another owner's deadline
   delayed. Found: finding 1 (availability and growth), finding 5 (a class of
   player without slots).
4. **What I would delete.**
   - `ADF_GRID_EXHIBIT` and `ADF_GRID_PUBLIC_REACTORS`: MARKET.md says both
     are off the grid; two switches exist only to break the page.
   - `GRID.wire_loss` and its `k` arithmetic: the wire loses nothing.
   - The flush in `socket_set`, and with it most of finding 1.
   - Sockets as their own table and tool, merged into a bank's sell offer
     (round 1; dispatched "if smaller", not done).
   - `migrateMoney` and the old-schema drop in `market-store.js:5-9`: live has
     no economy table to migrate.
   - The second copy of every money field, `price_basis: 'given'`, and `link`
     beside `links[0]`.
   - Claims wording in `land_get` and `parcel_open`, and the guide's Modes
     section.

## Verified myself

- `npm test` in the export: 468 tests, 467 pass, 1 skipped, 0 fail.
- The landing switch and the refused ship, on the real server with
  production's environment (`run/landing.log`).
- Attacks A, B, B2, C, C2, D, D2, E, F, F2, H and the audit run
  (`run/attack.log`, `run/attack2.log`, `run/audit.log`).
- Six kills of the real server with the books checked by SQL
  (`run/kill.log`).
- The suite's two randomized economy tests under seeds 1 to 10: every
  invariant held in all 20 runs; seed 10 of the market test failed only its
  own coverage count (one action kind ran 19 times, 20 wanted), as in round 1
  (`run/seeds.log`).
- The player walk over MCP as a new account (`run/tools.txt`,
  `run/guide.txt`).
- Staging, read only: holdings, a design's stats, the books read, the bundle.

## Not verified

- The reviewer's 30-sol run on this head (not recorded yet).
- The rollback, client and grid phases of `rehearse.mjs`: I relied on the
  reports at 96710a1.
- A sol boundary on the real server: mine never reached one, so the audit
  result is from the fixture.
- A kill inside a grid batch, the rented fabricator and the visitor rules:
  the suite's tests only.
- The browser, a real phone, systemd, the tunnel, Korolev with a player.
- One harness fault of mine, not the server's: my first launcher exited and
  closed the server's output pipe, and the server died on its next log line.
  Started detached, it ran through the rest.
