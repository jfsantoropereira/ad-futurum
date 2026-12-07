# Council review: the economy build, commit 1b6e70c (member: fable)

Range 896216f..1b6e70c, read and run from an export of the commit in
`adf-market-data/council/fable/src` (never the working tree). Scripts and logs
are in `adf-market-data/council/fable/scripts` and `.../run`. Nothing in the
repo, the live folder or any service was touched; every database was a copy of
`adf-20261130T1000Z.db`.

## Verdict

**7 / 10 for "ready to deploy on the owner's go".**

- Deploy day itself is safe. I repeated the first start at this commit on a
  backup copy and got the runbook's numbers exactly. No player's account,
  session, key, ship or design changes beyond what the runbook says.
- I found no way to take another player's energy, money or things, to make a
  balance negative, or to create money outside the page.
- I would not let ships land on 10 December on this commit. With
  `ADF_LANDING=on` the deploy arms that landing with no further gate, and four
  findings below go live with it: one operations trap and three holes a hostile
  player can use, all reproduced.

Smallest safe path: fix findings 1, 3 and 4 (each is a few lines), then deploy
once. If the exhibit fixes are wanted live today, deploy with `ADF_LANDING`
unset; nobody has a plot, so no economy write can succeed, and the switch goes
on with the fixes before the close.

**What makes it a 9:** findings 1, 3 and 4 fixed; the owner's ruling on 5; the
guide changes in 6; `tools/deploy/rehearse.mjs` re-run on the final head and
the runbook's header updated; the 30-sol simulation and the reviewer's verdict
on the head, which PLAN.md says the council waits for and which is not
recorded.

## Findings, ranked

### Blocker

None for the deploy itself.

### Should fix before deploy

**1. The landing switch, turned off after the deploy and on again after the
close, freezes the world for good.** Reproduced.

- The first start with the switch on records the close as the landing time
  (`server/account-store.js:372`). If the switch is later turned off, the world
  runs past the close. Turned on again, the landing asks for the recorded,
  past time and the world refuses `landing_late` (`server/world.js:2914`). The
  job retries every minute for ever (`server/landing.js:706-712`), and the
  world holds everything at the landing time meanwhile.
- `scripts/landing-switch.mjs off-on` on a backup copy with one honest hold:
  `landing: ApiError: landing_late` every minute, 0 landings, 0 plots, 0
  exhibit events in 150 s. The control (server simply down across the close)
  landed the ship and the exhibit ran. Logs: `run/landing-off-on.log`,
  `run/landing-down.log`.
- Switching the landing off is what a person would do at 22:21 BRT if the
  landing misbehaved. The runbook's decision 2 says that switched on after the
  close "they land a minute after that start". That is false once a time is
  reserved.
- Smallest fix: when the reserved time is behind the world's last write and
  the window has not landed, reserve again (now + 60 s) instead of refusing.
  Until then, add the manual repair to the runbook: stop, delete the window's
  `landing_times` row, start. I ran that on the frozen copy
  (`scripts/landing-repair.mjs`): the ship landed a minute after the start and
  the exhibit ran again.

**2. The runbook's evidence is for d1e5fb9, not this commit, and the head has
no simulation.**

- 19 commits separate them, including 405 changed lines in `server/world.js`
  and the three rule changes of 7641654. `docs/API.md` still says "Rehearsed
  at d1e5fb9".
- My partial repeat at 1b6e70c passed (see "Verified"). Not repeated at the
  head by anyone: the rollback, client, window and grid phases of
  `rehearse.mjs`.
- PLAN.md's last entry says a 30-sol run and the reviewer's verdict follow the
  three rulings and that the council waits for them. Neither is recorded. The
  last recorded verdict is "NOT READY for real players on 10 December".
- Fix: run `rehearse.mjs` (all phases) and the 30-sol simulation on the final
  head; record both.

### Should fix before the landing (10 Dec 01:21 UTC)

None of these can be reached before a ship lands: every economy write needs a
plot.

**3. Redemption rows are unlimited, and each one makes every grid round and
every later redemption slower.** Reproduced.

- `market_take` with no `id` posts a `grid_redeem` row. It skips the posting
  limit (`server/econ/market.js:254-260`) and `count` leaves such rows out
  (`server/econ/market-store.js:111`). A row that cannot flow (the claimant's
  `into` bank is full) stays open for 7 sols (`server/econ/grid.js:89-104`).
  The grid round walks every row, and every new redemption first runs a round
  and reloads all rows.
- `scripts/attack.test.mjs` test A: one account owed 2 MJ posted 8,000
  redemptions of 1 J in 8,000 simulated seconds with no refusal. One grid
  round then took 82 ms (6 ms at 600 rows). The 8,000 posts took 415 s of
  server time, 52 ms each on average against 3.8 ms each for the first 600.
  Log: `run/attack-A-8000.log`.
- Both costs grew in step with the row count. Extrapolated, not measured: one
  account at the allowed one write a second reaches about 86,000 rows a day,
  where a post would cost about a second on the server's only thread.
- Needs: two cheap accounts with a plot each and 1 J of title between them.
- Smallest fix: one open redemption per claimant and debtor bank, and close a
  redemption that moved nothing in a round.

**4. A one-joule link holds another player's power offer shut.** Reproduced.

- An offer takes one link at a time (`server/econ/market.js:247`,
  `contract_active`). `linkOffer` has no minimum quantity and does not check
  that the taker's end can flow (`server/econ/grid.js:62-87`).
- Test B: Mallory linked 1 J from Alice's sell offer into her own full bank,
  with 1 J held. Bob's take was refused `contract_active`, and still was after
  20 rounds with 0 mJ delivered. The same against a bank buy order, from an
  empty bank, with nothing held.
- The offer's owner can only cancel the whole offer and post again. One
  account can hold 48 offers shut (16 per landed ship) at no cost.
- Smallest fix: unlink a link that moved nothing in a round for a cause at the
  taker's own end, and set a minimum link (1 MJ, as for `pay`). The right fix:
  a take splits off its quantity and leaves the rest of the offer open.

**5. A one-sol rental can leave the lessor's bank full of someone else's
energy indefinitely.** Owner's ruling needed; MARKET.md is silent.

- The engine's rule is that energy the renter stored is still the renter's
  after the bank returns (docs/ECONOMY.md, Rent). The lessor then holds it,
  cannot use the room, and has no way to push it out; only a creditor pulls.
- `scripts/attack2.test.mjs` test D: rent 100 J for one sol. The bank came
  back holding 100 MJ, with the lessor's title at −99,999,900 J.
- A stock bank is 5.9 GJ of room and 1.59 TJ to make. This is the only place
  I found where a player loses the use of a thing past what they agreed to.
- Smallest fix within the page: rent keeps accruing while the renter's energy
  stays in the returned bank. Or give a debtor a right to deliver owed energy
  to a creditor's bank at par.

**6. A new agent cannot work the economy from the tools and guide alone.**
Connected to staging's `/mcp` as a spectator: 28 tools, 1,216 characters of
instructions, a guide of 89,185 characters (`run/mcp-spectator.json`,
`run/guide.md`).

- **What it owns: yes, with luck.** The route is in the guide's market
  section: `land_get({})`, `machines_list({})`, `market_list({site,
  book:"holdings"})`, `balance_get({owner:"me"})`. That section starts at line
  826 of 1,063, after the design format and the ground engine. The server's
  instructions never mention money, a market or power, and say "Start with
  guide for the design format".
- **Earn its first joule: no.** Nothing says that generation stored in your
  own bank is income, or that the only income without a bank is charging a
  machine at a public reactor and discharging it under a buy order. No tool
  lists the public reactors and the guide gives neither their IDs nor their
  positions. `site_things` reaches 128 m on a field kilometres wide. They are
  in `content/landing/<site>.json`, which no text names.
- **Trade power: partly.** The guide's grid paragraph is correct and
  complete, but it uses "title" throughout and never defines it. The only
  definition is half a sentence in `site_balances`.
- What would confuse it:
  - `market_take` has six meanings chosen by which fields are present: buy,
    sell into a buy offer, rent, deliver by machine, link power, and redeem
    with no `id`.
  - `bank` and `into` are two names for the same end of a bank buy order.
  - `price_mJ_per_J` is per joule sent for a bank and per joule received for a
    fabricator.
  - Balances are in J, batteries in Wh, prices in mJ per J.
  - `balance_get` shows `available_J`, but writes are checked against a
    stricter figure the agent never sees (`server/econ/wallet.js:62-67`).
  - `land_get` and `parcel_open` still speak of claims, which are off.
  - The guide's Modes section explains founder mode to a player.
- Smallest fix: put a "Money and power in ten lines" section first in open
  mode (what a balance is, what title is, the three ways to earn, the reactor
  IDs and positions), mention it in the instructions, and give redemption its
  own tool.

**7. One refused ship stops every landing and the whole world.**

- `landShips` lands all ships in one transaction and refuses the lot on
  `landing_<problem>` or `landing_thing_exists` (`server/world.js:2919-2937`).
  The world, exhibit included, is held at the landing time until it succeeds
  (shown by finding 1's run).
- Smallest fix: leave a refused ship in transit and land the rest. Add a
  runbook step for 9 December: the window phase of `rehearse.mjs` on that
  day's backup with the real holds untouched, and a person watching the log at
  the close.

### Can follow

8. **Shipping energy is still a number.** `shipping_J` and `landed_cost_J` are
   in every design's stats (`shared/design.js:1065-1066`, guide line 188).
   MARKET.md rule 7 says shipping energy is in no number. Delete both and
   `ECON.shipping_J_per_kg`.
9. **Holdings are not public as a list.** Book `holdings` needs a sign-in and
   shows only the caller's (`server/econ/routes.js:67`). Rule 9 says holdings
   are public. Things are public one region at a time; take an `owner`
   argument.
10. **Rent does not reach the owner as time passes.** It is held and paid at
    the return (`server/econ/market.js:346-351`). The lessor cannot spend it
    during the term.
11. **Plots can be exhausted by cheap accounts.** There are 53 spots at Jezero
    and 66 at Korolev, three per login, handed out in sign-up order
    (`server/landing.js:503`). Landing everyone's first ship before anyone's
    second is a one-line change of that sort order. Owner's call; PLAN.md
    already notes it.
12. **Nothing audits live.** `deadline_deferred` and `books_error` reach only
    the log. `auditEconomy` runs only inside the soak and simulator tools.
    Add a tool that runs it on a backup copy, and a line in the runbook.
13. **`econ_charges` grows without bound.** 22,796 rows and 4.6 MB after one
    soak sol of the exhibit alone. Prune or roll up old recharges.
14. **One failing link defers the site's whole grid round.** The round is a
    single job, `grid:<site>`. I found no input that makes a link throw.
15. **Docs disagree with the code.** ECONOMY.md says `setParcelOwner` is
    refused `no_entry` when another owner's machine stands on the plot. The
    code cuts that machine's program instead (`server/world.js:2871-2899`),
    which is the better behaviour: no visitor can block a sale or a
    foreclosure. ECONOMY.md's status line and "every battery full" are stale.
16. **The runbook does not check `ADF_DEV_PLACE`.** Set, it opens a route that
    makes plots (`server/world.js:188`). Add a `grep -c` on the unit.
17. **One test is timing-dependent.** `server/test/world.test.js:178` failed
    once in the full run under host load 22 and passed alone three times.

## The four questions

### 1. Safe to deploy on the live database and world?

Yes for deploy day, following the runbook, with finding 1 fixed or documented.
I would block the landing, not the deploy, on findings 1, 3 and 4. The
migration and rollback claims held where I checked them (below). Rollback is
restoring the backup with the old code; I did not repeat the old-code-on-new-
database run.

### 2. Does it do what MARKET.md says and nothing else?

In substance yes.

- Contradicted or missing: findings 8, 9 and 10. The recommended price adds
  Mars energy only for things built on Mars and for a plot's groundwork; a
  landed machine keeps its design's make-energy.
- Silent on the page and decided by the engine: finding 5.
- Built beyond the page, all information or server protection: the trade
  tape's round-trip flags and ten-sol median, `gift_decline`, `parcel_open`,
  the `books_error` hold, the limits of 16 offers and 16 programmed machines
  per ship, the 1 MJ minimum payment.

### 3. Rule integrity between players

- **Another player's energy, money or things:** not found. Every title debit
  is the debtor's own act, except the two that are backed by energy arriving
  in the same transaction (a rental's return, a foreclosure). Finding 5 is the
  cost of the first.
- **A negative balance:** not found. A bank buy with no money left the debtor
  holding exactly what it owed through pay, gift, a free socket, a free power
  sale, a rental return and a foreclosure (tests C, D, E; audit clean each
  time).
- **Money created:** not found. Title sums to zero; loops lose a tenth per
  battery.
- **Stopping a site's turn:** findings 3 and 1.
- **Another owner's deadlines:** not found; I relied on the suite's deferral
  tests.
- **Unbounded work:** finding 3. Gifts, offers and programs are capped;
  commands are throttled at one a second per plot.
- **Rights of entry:** machines never block machines, and work is confined to
  the owner's own plots (`server/world-land.js:241-246`). By the guide's rule
  5 a rented machine parked on its lessor's plot is not dug under, so it can
  keep the lessor off that ground for the term; I did not run this.
- **Rounding:** at most one joule per charge leg, against the payer.

### 4. As simple as it can be?

No. What I would delete or merge, losing nothing on the page:

- **The socket as its own thing.** `socket_set`, `econ_sockets` and book
  `sockets` become a power sell offer from a bank that serves both wire links
  and visiting machines, as a bank buy order already serves both. Par draws
  stay.
- **`bank` and `into`** become one field.
- **Redemption** leaves `market_take` for a tool of its own.
- **The real kind in `econ_market.kind`.** Seven kinds are stored as four and
  recovered by reading the terms JSON (`server/econ/market-store.js:52-58`).
  Free to change before the first deploy; a migration after.
- **Compatibility for economy rows live never had:** `legacy_t1`
  (`server/econ/store.js:62-67`), bank orders without `credit_mJ_per_J`, the
  rebuild of older sales in the trade history. Live has no `econ_*` table.
- **Claims.** Off in open mode, but the code, routes and wording remain
  (`server/mcp.js:281,295`, `server/world-api.js:28,127`).
- **`rounding_J`**, the one-joule holds on bank rentals and loans.
- **`available_J` against `spendable_J`:** show the figure that is enforced.

## Verified myself

- **Suite.** `npm test` in the export: 438 tests, 436 pass, 1 skipped, 1 fail
  (finding 17). `npm run build` passes.
- **Migration.** First start at 1b6e70c through `server/index.js` with
  production's environment on a copy of the 10:00 UTC backup
  (`scripts/migrate.mjs`, `run/migrate.log`): answering after 5.2 s under load
  22. Integrity ok, 0 foreign key problems. Players 6 to 7 (PUBLIC added),
  three legacy balances cleared, sessions 2 and agent keys 5 unchanged, ships
  5 to 15, cargo 0, designs 49 to 72, things 1,449 to 1,455, programs 40 to
  42, 16 economy tables, landing time reserved at the close, 0 landings. The
  same after three SIGKILLs and restarts.
- **Player designs.** The live backup holds none (all 49 designs are
  FOUNDER's), so the new design physics can invalidate nothing of a player's.
- **Soak.** `tools/econ/soak.mjs --sols 1 --kills 2` at the head: SOAK
  PASSED. Every audit exact through a random kill and a kill inside a meter
  write; no machine slept or ran flat (`run/soak.log`).
- **Exhibit.** The runbook's ten-minute `tools/deploy/exhibit.mjs` on my
  migrated copy, as the runbook expects: 28 of 80 machines changed, 12 stopped
  by design (`at_grade` 6, `cancelled` 4, `no_soil` 2), 26 standing by, none
  under 6% (`run/exhibit.log`).
- **Randomized economy tests under other seeds.** The 350-action market test
  and the 300-purchase grid test, seeds 1 to 12: every balance and audit
  invariant held in all 24 runs. Seed 10 of the market test failed only its
  own coverage count (one action kind ran 19 times, 20 wanted).
- **Findings 1, 3, 4, 5** and the solvency checks: by the scripts named.
- **package.json and package-lock.json** unchanged since 896216f.

## Not verified

- systemd, the real unit, the tunnel, Tailscale; a real phone; Korolev with a
  landed player.
- The client beyond its build.
- The rollback, client and grid phases of `rehearse.mjs` at the head.
- Any simulation on the head.
- The power physics in `server/world-power.js` line by line: I read it and
  relied on the audits. The fabricator's floor, and a kill during a grid round
  at the head, rest on the suite's own tests.
- A signed-in agent's view on staging: I had no account there.
- The other two reviewers' reports: not read.
