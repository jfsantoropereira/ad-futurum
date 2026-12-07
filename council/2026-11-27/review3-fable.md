# Ad Futurum release candidate, council round 3 (fable)

Reviewed 2026-11-27, 22:47 to 23:55 UTC (19:47 to 20:55 BRT). Candidate: `/srv/workspaces/personal/scratch/adf-work`
(staging on 4311 holds the same source and the same built files; it also keeps unused files of two
older builds). Baseline: the live folder. Paths below are relative to the candidate unless they
start with `ev/` or `scripts/`, which sit beside this file. My servers, all from a private copy
(`tree/`): 4430 (fresh data, round 2 attacks, render queue, the client), 4431 (sign-up, agents),
4432 (read and storage fairness), 4433 (the deploy steps on a copy of the 23:00 UTC hourly
backup). Nothing was written to `/tmp`, to live or to staging.

I wrote the server half of the second fix round in another task. I have tried to be harder on it
than on the client half, and the one major below is in it.

## Scores

- **A, "safe and correct to deploy over live": 8.5 / 10.** Safe: yes. I walked the deploy steps
  as they are written, then the rollback, then forward again, each with one server on the file:
  no row a player owns changed at any switch, and every command in the notes ran as printed but
  one (minor 5). Every round 2 attack I reran is closed, mine and the other two reviewers'.
  Correct: one of the new shares is still too easy to spend. One caller uses up its address
  group's storage day in 22 seconds by saving and deleting, and on IPv6 one subscriber can now
  shut reads for everyone in its /48 (M1). Both stay inside one address group; nobody else on
  the site notices. It is a change of about ten lines. If the choice is to deploy today as it is
  or to wait, deploy: live still has the round 1 blockers open, and this release closes them.
  I hold back the 9 because the fix is small and the flaw is of the same kind as round 2's.
- **B, "fit to be live and public after this release": 7.5 / 10** (round 1: 5, round 2: 6.5).
  One account can no longer fill the disk or shut a pool for the site; drafts are private; an
  agent that saves every second gets its pictures; a refusal says why; there is a way to remove
  abuse once the key is set. What keeps it from 9 is outside this release: the tunnel does not
  survive a reboot, there is no git, the first screen is a form, the fleet stalls, nothing was
  tried on a real phone.

0 blockers, 1 major, 10 minors. Past M1 what remains is polish or already known.

## Major

### M1. One caller can spend what its whole address group shares: the day's storage in 22 s, and on IPv6 every read of its /48
The second fix round shares the site's pools out by address group (an IPv4 address or an IPv6
/48) so that no group can take them from the rest. That works (see "What held up"). Inside a
group nothing is shared out, and on IPv6 the group grew from a /64 on live to a /48: one phone
is a /64, and a carrier's /48 holds up to 65,536 of them.

- **Storage.** A group may add 32 MiB of new designs a UTC day. The count is of bytes written,
  and a delete gives nothing back (`server/capacity.js:114-117`; `game.remove` never tells it).
  Measured (`scripts/s3-storage.mjs`, `ev/s3-storage.txt`): 16 accounts on 16 /64s of one /48
  saved and deleted a 150-byte design (51 KB with its stats) 657 times in **22 seconds**. The
  store did not grow (0.19 MiB before and after). After that a neighbour in the same /48, on its
  own /64 with its own account, was refused its first save: `429 storage_rate`, `Retry-After
  3120` (the seconds to UTC midnight: up to 24 hours). Its agent is told "Your network has saved
  its share of new designs for today"; the factory's paste box says only `WAIT`
  (`ev/client/factory/phone-8-paste-storage-rate.png`). Someone at another address saved as usual.
  Behind one IPv4 address (a carrier address, an office) two accounts did the same in **10
  minutes**, at the address's 120 writes a minute, and a third player behind that address was
  then refused a first save (`ev/s3c-storage-ipv4.txt`). That case is new too: live has no such
  share.
  Honest use is far from it today: saving under one name adds nothing, and with new names a
  day holds about 7,000 saves of a 21-part rover (4.6 KB with its stats) or 650 of an
  array-heavy design (50 KB), for all players behind one address together. So this is a way to
  grief, not something players will walk into at four players.
- **Reads.** The read budget is per /48 (`server/read-budget.js:76`). Measured
  (`scripts/s1d-neighbour-reads.mjs`, `ev/fair/s1d-neighbour-reads.txt`): one /64 with no
  account, validating a 180-byte design in a loop, kept every other /64 of its /48 at `429
  read_budget` for design lists, machine pages, ground pages and placements, 15 of 15 each, for
  as long as it ran. 113 of its requests were served; the other 66,758 were refused and cost it
  nothing but kept the bucket empty. Visitors from other networks were all answered, and the
  neighbours were back 12 s after it stopped. On live the same loop touches its own /64 only.
  Behind one IPv4 address nothing changes from live.
- What a neighbour sees: an empty MINE on a first visit, own designs that do not open, no
  live machines, and saves refused until tomorrow. The site itself is fine.
- Why not a blocker: it needs someone hostile or a broken script in the same carrier prefix or
  behind the same address, it cannot be aimed at a chosen player, no data is at risk, and live
  has four players.
- Fix: count a group's day as net bytes (give back what a delete frees, never below zero) and
  let one account take a part of it at most; give each /64 a floor inside its /48, as each group
  has one inside the server's budget; label `storage_rate` `TOMORROW`.

## Minors

1. **The render queue is fair between accounts, and accounts are cheap.** With 120 accounts of
   one /48 keeping their lines full, an honest agent's `design_save` answered after its full 6 s
   with `rendering` for both pictures, and `design_preview` brought them 4 to 14 s later
   (`ev/s4-render-queue-120.txt`; with 16 accounts both pictures still came with the save, in
   3 s). The save never failed. By the module with a stand-in renderer
   (`ev/s4b-render-lines.txt`): 500 accounts, 16 s a picture; 1,024, and every line is taken, so
   a new account's pictures never come (`server/previews.js:17,182`). 1,024 accounts are three
   and a half quiet hours of sign-up from one address. Fix: one turn for each address group,
   its accounts taking turns inside it, as visitors already do.
2. **Four IPv6 /48s hold the engine's read ceilings shut.** A group may take a quarter of a
   kind's ceiling a second (`server/read-budget.js:43`), so four groups take all of it. Four
   /48s with six /64s each, 140 requests a second, inside every count a minute, for as long as
   they like: 66 of 66 honest ground pages and 66 of 66 scans answered `503 overloaded`
   (`ev/fair/s1b-ceiling-burst.txt`). In the browser the base still draws and I could see no
   difference at the arrival view (`ev/fair/attack-jezero-phone.png` beside
   `quiet-jezero-phone.png`); an agent's `terrain_scan` is refused. Better than live, where one
   /56 does it. Fix: a tenth instead of a quarter, or keep part of each ceiling for groups that
   have had nothing this second.
3. **Sign-up on a busy hour.** As the notes say: 14 addresses for about a minute made 619 accounts,
   and for the rest of the hour any address shared by many (a carrier address, a /48) gets 5
   sign-ups; people at an address of their own are not affected (`ev/s2-signup.txt`). On live
   four addresses close sign-up for everyone. Also: attempts are counted per /48 now, so of 40
   phones of one mobile carrier signing up in a row, 30 were made and 10 told to wait 19 s.
4. **Account event streams: 16 for an address group** (`server/events.js:12`; none on live, 50
   an address in round 2). By reading: the 17th open factory behind one carrier address or in
   one /48 gets no live updates of what its agent saves, and four accounts with five tabs each
   take all 16.
5. **Deploy notes, four small things.** The steps work as written (below). (a) "Deploy again
   from step 3" after a rollback fails at step 4 if `$B` is the same folder: `VACUUM INTO`
   answers `output file already exists`, with the server stopped and the entrance closed
   (`ev/deploy-6-forward.txt`). Say "with a new `$B`". (b) Step 8's "prints `45`" is true only
   while no player has a published design: my copy printed 50. Count FOUNDER's. (c) Step 8's
   `head -c 300` of the stats ends before `"storage"`. (d) Every new share rests on the server
   seeing each visitor's own address, which nobody has verified for the tunnel. Add one check:
   with the admin key, `reads.groups` in `/api/admin/stats` goes above 1 after visits from two
   networks. If it stays at 1, all visitors are one group: two streams, 30 sign-ups a minute and
   32 MiB a day for the whole site.
6. **A stream that opens and then says nothing** (a proxy that buffers). The client stays in
   `live`, reads one machine page and waits: no watch on the clock frames the server sends every
   15 s (`client/src/scenes/mars/machines.js:506,747`). Machines go on along the plans in hand
   (`ev/client/stream/log.txt`, the `silent` line). Refused and dropped streams are handled
   well. Not new in this release. Fix: leave the stream when no clock frame has come for 40 s.
7. **The design store's ceiling needs the owner when it is reached.** 32 address groups for one
   day fill 1 GiB; then every new save answers `storage_full` until `ADF_DESIGN_STORE_MB` is
   raised. The signal is a log line an hour from 80% and a figure in the stats. Suspending an
   account frees nothing and there is no tool to remove an account's designs. By reading: at
   exactly the ceiling even a smaller replacement is refused (`server/capacity.js:108`, `>=`).
8. **Small things a held or deleting player meets.** A held owner who unpublishes a design
   cannot publish it again (`publish_held`), and nothing but that button tells them of the hold.
   Deleting your own design after you saved a newer one under its name answers "Design belongs
   to another player" (`ev/deploy-4-after-upgrade.txt`). MINE lists 50 of up to 200 designs, so
   DELETE reaches only those (`client/src/scenes/factory/data.js:84`).
9. **Reserved names, two edges** (`ev/names-offline.txt`). `Dev` alone is refused, and it is a
   common first name (`Dev Patel` passes); so is any name with the word `NASA` in it. A role
   with a number as its own word passes: `Support 1`, `Operator 7`, `Staff 2`. Accounts made
   before keep their names and sign in.
10. **Carried from round 2, unchanged:** every preview answers `no-store`; withdrawn cargo logs a
    404 in the console; a 133-byte design can carry 48 KB of stats, so ten of them fill an
    account's first-day quota (the refusal says what to do). The fix authors' own
    `tools/clientfix/feed-screen.mjs` failed once on my server because only one of the six
    machines on screen moved in 20 s: that is the fleet's stalls, not the polling.

## Round 2 findings

| Round 2 finding (who) | Now | Evidence |
| --- | --- | --- |
| One account or one IPv6 block shuts design reads for everyone (fable M1) | **closed**: same script, 20 of 20 honest reads answered under both floods; batches refused past 8; no ceiling on database reads | `ev/r2/fable-a8-ceiling.txt` |
| Callsign filter refuses Leon, Elton, Space Cadet; passes Moderator, NASA (fable M2, opus m1) | **closed**: all twelve ordinary names pass, the five identities are `name_reserved`; old accounts under reserved names sign in | `ev/r2/fable-a5-names-mcp.txt`, `ev/deploy-4-after-upgrade.txt` |
| Rules not told to player or agent; no way out at quota (fable M3, sol minor) | **closed**: MCP errors name the field and carry a hint; the guide has the rules; `design_delete` and `design_unpublish`; the paste box says `PART 3 NOTES`, `DESIGN LIMIT`; "Rover #2 (v1.1)" saves | `ev/r2/fable-a5-names-mcp.txt`, `ev/s6-mcp-agent.txt`, `ev/client/factory/*.log` |
| An agent that saves often loses pictures, then gets 429 on the whole call (fable M3, opus N2) | **closed**: 120 saves back to back, 2 pictures each; the 61st in a minute is a tool error with `retry_after_s`; four accounts draining renders no longer starve another (minor 1 for many accounts) | `ev/s6-mcp-agent.txt`, `ev/r2/opus-agent-previews.txt`, `ev/r2/opus-agent-pace10.txt` |
| One /48 closes sign-up for the hour; a place spent before the password work (fable M4, opus N1) | **closed**: opus's flood made 8 accounts and three honest sign-ups after it all got in; 400 refused attempts cost no place; one name from three addresses at once makes one account | `ev/r2/opus-signup-flood.txt`, `ev/r2/fable-a3-signup.txt`, `ev/s2-signup.txt` |
| One /48 takes a site's streams (fable M4, opus table) | **closed**: 6 for a /48; a fresh viewer got a stream at both sites after both attacks | `ev/r2/fable-a7-streams.txt`, `ev/r2/opus-stream-hog.txt` |
| No site-wide storage ceiling or free-disk floor (opus N3, sol M4, fable M4) | **closed**, with minor 7 and M1: `507 storage_full` at the ceiling and under the disk floor, reads, loading and sign-in go on | `ev/s3-storage.txt`, `ev/s3b-disk-floor.txt` |
| Rollback gives up privacy and moderation, notes say nothing (sol B1, fable minor 2) | **closed by procedure**: the notes list the five losses and close the entrance first; I measured the same five (200, 200, 200, 200, 201) and the holds back in force afterwards | `ev/deploy-5-rollback.txt`, `ev/deploy-6-forward.txt` |
| Retired founder designs loadable anew; deleted designs readable by id (sol M1, fable minor 5) | **closed**: 404 for a new load, the ship that holds one adds and removes copies, the deleted one is 404 for others | `ev/deploy-4-after-upgrade.txt` |
| Factory visit spends a small address quota (sol M2) | **closed**: no count a minute on database reads; 3,740 list and design reads from 110 /64s all answered; 12 agents and a browser in one /48 all answered | `ev/r2/fable-a8-ceiling.txt`, `ev/s7-mcp-cost.txt` |
| A late Factory answer can show a draft after sign-out (sol M3) | **closed**: the authors' five cases pass on my server at both sizes (16 of 16), and mine with a save and with cargo on their way | `ev/client/authors/stale.log`, `ev/client/factory/*.log` |
| Moderation would start disabled; notes wrong about the key file (sol M5, opus m3, fable minor 1) | **closed** in the notes (step 2, walked with the key file under my folder). Live has no key until the owner approves one | `ev/deploy-2-walk.txt`, `ev/deploy-3-step8.txt` |
| Hidden design comes back with a one-byte resave (opus m2, fable minor 4) | **closed**: `publish_held` for the changed copy and for anything else; lifted by unhide, also after the owner deleted the design; only the publisher is held, not an account with a private copy of the same content | `ev/r2/fable-a6-drafts.txt`, `ev/s8-suspend-cargo.txt` |
| Deploy notes are prose (fable minor 1, opus m3, sol B1) | **closed**: commands, walked (minor 5 for four details) | `ev/deploy-2-walk.txt` |
| MCP batches multiply by 100 (fable minor 3) | **closed**: 8 a POST, each counted; 9 answers `batch_too_large` | `ev/s6-mcp-agent.txt` |
| No unpublish in the browser (opus m4); wrong label at quota, no delete (sol minor) | **closed** | `ev/client/factory/phone.log`, `desktop.log` |
| Carrier address gets less than before (opus m5) | **closed** for sign-up (8 at once all made; 28 in a row; 30 a minute and 300 an hour as on live); streams stay 2 an address, then polling | `ev/r2/opus-signup-flood.txt`, `ev/s2-signup.txt` |
| `?file=` fetches any URL (opus m7) | **closed**: authors' check 28 of 28 on my server; both readers refuse another origin, `..`, a backslash and anything outside `/content/` (read) | `ev/client/authors/file-param.log`, `client/src/render.js:44` |
| Account event streams, 256 for the server (fable minor 6, opus m7) | **partly**: 1,024 now, with 16 a group (minor 4) | `server/events.js:12` |
| IPv6 /56 groups lump mobile subscribers (fable minor 7) | **open, wider**: /48 now (M1) | `ev/fair/s1d-neighbour-reads.txt` |
| Docs: three codes missing from the error table (fable minor 12) | **closed** | `docs/API.md:558-565` |
| Previews cannot be cached (fable minor 10, opus m8); 404 in the console for withdrawn cargo (fable minor 11) | **open**, polish | |
| Touch: far drag in the upper third, one late desktop drag (fable minors 8, 9; sol minor) | **not in this release**: the three scenes' files are the same bytes as in round 2; short pass below | `ev/client/touch/mobile.log` |
| Long scheduler steps (sol M6, opus m6, fable minor 13); no CSP (fable minor 14) | **not in this release** (steps of 20 to 150 ms in my logs, host at load 25 to 55) | `ev/server-4430.log` |

## What held up

- **Tests.** `npm test` 197 of 197, none skipped; `check-v2` 40,606 checks, none failed; the
  build is clean (`ev/npm-test.log`, `ev/check-v2.log`, `ev/build.log`; data on disk).
- **Reads are fair between groups.** With 6 and then 30 IPv4 addresses each sending 12 of the
  dearest validations a second, a visitor from a fresh address each second got every read (list,
  design, validation, machine page, scan, things, changes, placements: 12 of 12 each), and one
  address that stayed and read twice a second for 10 s got 20 of 20: that is the floor working
  (`ev/fair/s1-fair-reads.txt`). The dearest design the schema lets in costs 5 ms to validate
  (`scripts/heavy-design.mjs`). A cold Mars visit is 4 reads and 13 ms of budget
  (`ev/fair/quiet-visits.txt`); an MCP call costs its group 1 to 1.5 ms, so 12 agents calling
  every 0.4 s behind one address were all answered, with a browser beside them
  (`ev/s7-mcp-cost.txt`). Writes are cheap too: the heaviest cargo change I could make took
  52 ms and a bystander's read never waited more than 16 ms (`ev/s5-write-cost.txt`).
- **Sign-up** behaves as the notes say, to the number (`ev/s2-signup.txt`).
- **The agent path.** Tools now include `design_unpublish` and `design_delete`; on day one an
  agent with versioned names is told `design_quota` with what to do, deletes, and saves again;
  deleting a founder's design is refused (`ev/s6-mcp-agent.txt`).
- **The deploy steps, walked as written** on a copy of the live code and of
  `adf-20261127T2300Z.db` (`ev/deploy-1-seed.txt` to `ev/deploy-6-forward.txt`). Under the live
  code I made six accounts (among them Space Cadet, Leon, Dev, NASA Fan), an agent key, a draft
  with a field the new schema refuses, a 100 KB design, published designs, a design deleted
  while another ship carried it, bay cargo of five designs and pallet cargo in two slots, and
  put a retired founder design on one ship by hand. Then steps 1 to 8: the content and
  dependency check prints nothing (also from the real candidate against the real live folder,
  as a dry run); the key file is `600 admin`; backup, copy, start. All 13 tables I compared
  were row for row the same after the start as in the backup; old sessions and the old key
  work; all six sign in; the three manifests are as the live code gave them (one with the
  design I added by hand); the smoke journey
  ends `no errors`. The live unit has the environment the notes list and no
  `ADF_TERRAIN_REBASE`.
- **The hold and the retired-design rule against cargo that exists.** After hiding a design
  that sat in one ship's bay and another's pallet: both manifests read and fit, the holders can
  unload it (and one who unloads it cannot load it again), the owner's other published design
  stays public, the owner publishes nothing until the unhide. A suspended owner's design stays
  on the ship that holds it and nobody loads it anew until the restore (`ev/s8-suspend-cargo.txt`).
- **Rollback and forward again**, by the notes: the old code starts on the file the release
  leaves with every row the same (14 tables by hash), serves the same manifests and reads a
  design the release saved; forward again the hide, the hold and the suspension are in force.
  (The three `FAIL` lines in `ev/deploy-6-forward.txt` are my script expecting the suspended
  account to sign in and a manifest I had changed myself to be unchanged.)
- **The factory, by its buttons, at 390x844 with touch and at 1280x800**
  (`ev/client/factory/phone.log`, `desktop.log`, `sheet-phone.png`; 28 checks each, all pass).
  PUBLISH becomes UNPUBLISH and a visitor can read the design; UNPUBLISH and the visitor gets
  404; DELETE says CONFIRM, goes back by itself after a few seconds with nothing deleted, and on
  a second tap removes the design from the server and the list; deleting a design my own ship
  carries leaves the cargo. No action over the stats, nothing off screen. Refusals read `HELD`,
  `HIDDEN`, `BUSY`, `WAIT 37 S`, `PART 3 NOTES`, `DESIGN LIMIT`, `STORAGE FULL`, `TOO LARGE`,
  `BAD NAME`. With a save on its way, a sign-out and another player signing in on the same tab:
  the save reached the server under the first player and the second player sees none of it;
  with the first player's cargo on its way, the second player's ship is empty. No page error in
  any of it. The authors' own checks also pass on my server: delete 28 of 28, refusals 28 of
  28, stale answers 16 of 16, `?file=` 28 of 28, publish 14 of 14 (`ev/client/authors/`).
- **Mars with the stream blocked** (`ev/client/stream/log.txt`): refused with 503 at Jezero on
  the phone and Korolev on the desktop, and dropped at Jezero on the desktop. Each time the
  base draws, the feed goes to `polling`, a machine page is read every 5 to 7 s, the stream is
  asked for once or twice in 100 s, and machines move as many as with the stream open (2 to 4
  of 16 to 21 moved more than half a metre in 40 s; 3 of 21 with the stream). No errors.
- **A tab opened before the deploy** (`ev/client/staletab/log.txt`). Step 5 copies `dist/` with
  `--delete`, so the old build's scene files are gone. A tab loaded on the old build and sent
  to the factory after the copy got one 404 for the old scene file, loaded the new build by
  itself and drew the factory; then Jezero. No page error.
- **Touch, a short pass** at 390x844 with my round 2 script (`ev/client/touch/mobile.log`). The
  three scenes' files are the same bytes as in round 2 and the numbers agree: on the Mars globe
  a pinch holds both fingers to 1 px and a drag to 1 to 6 px where the picture can be followed;
  at Jezero a drag slips 3 px after 114, a pinch 1 to 2 px, a 35 degree twist turns the view
  35.0 degrees, two fingers up tilt it from -12 to -2 degrees; at Starbase the camera ends
  where it did in round 2 to the decimal after each pinch, the twist is 35.0 degrees and the
  tilt -15.7 to -4.5. Nothing coasts after release; the page never zoomed or scrolled (scale 1,
  scroll 0 in all three). At Starbase my picture matching was poor this time (low match scores
  near local sunset), so I claim nothing new for its drags.

## What I could not check

- A real phone, WebKit, Firefox: everything is headless Chromium on software GL, host at load
  25 to 55.
- Which address the Cloudflare tunnel or ngrok hands the live process (minor 5d). Every share
  here was measured with `X-Forwarded-For` on my own servers.
- The 1 GiB ceiling at its real size (run at 3 MiB), the 1,024 render lines on a live server
  (run on the module with a stand-in renderer), the 200-design count limit and the event stream
  limits (read, not run).
- The legacy keys of the three real players (only hashes exist): their rows are unchanged
  through upgrade, rollback and forward.
- systemd itself: I ran the unit's environment by hand on port 4433 and did not touch the unit,
  the tunnel units or `/home/admin/.config`.
- Provider sign-in; the upgrade under load.
- The sign-out during a slow manifest read by the buttons: in my run the manifest had already
  landed. The account switch with cargo on its way and the authors' ship case cover it.

## Left behind

Nothing on live or staging (staging got no request from me but one status read). My servers on
4430 to 4433 are stopped. The databases under `data/` and the whole of `deploy/` (the copy of
the live code and of the backup) are deleted, so the paths the deploy logs print are gone; the
table hashes are in `ev/deploy-kept/`. `tree/` (a copy of the candidate with `node_modules`
linked), `scripts/` and `ev/` stay. One slip, mine: a wait loop of my own matched its own command line and never ended;
I found the two shells by their command line and stopped them by PID.
