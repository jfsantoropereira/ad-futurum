# Ad Futurum release candidate, council round 2 (fable)

Reviewed 2026-11-27, 20:53 to 21:50 UTC. Candidate: `/srv/workspaces/personal/scratch/adf-work`
(staging on 4311 runs the same files: `diff -rq` of the two trees is empty). Baseline: the live
folder. Paths below are relative to the candidate unless they start with `ev/` or `scripts/`,
which sit beside this file. My servers: 4430 (fresh data, attacks), 4431 (candidate on a copy of
the 20:00 UTC hourly backup), 4432 (live code on the same copy). All stopped, data deleted.

## Scores

- **A, "safe and correct to deploy over live": 7 / 10.** Safe: yes. The upgrade and the rollback
  both ran clean on a copy of live with player state added, and nothing a player owns changed.
  Correct: mostly. The release closes both round 1 blockers and makes drafts private on every
  route I found. It also adds three things live does not have: a per-second ceiling on design
  reads that one free account can hold shut for everyone, a callsign filter that refuses "Space
  Cadet" and "Leon", and limits that take an iterating agent's pictures away. None risks data.
  Deploying as it is still leaves the site better off than live; I would spend the hour on M1
  and M2 first.
- **B, "fit to be live and public after this release": 6.5 / 10** (round 1: 5). The disk can no
  longer be filled by one account, drafts are private, there is an hourly backup and a way to
  remove abuse once a key is set. Still open: the tunnel does not survive a reboot, the first
  screen is a form, the fleet stalls, one IPv6 /48 closes sign-up for the hour, and the three new
  items above.

0 blockers, 4 majors, 14 minors.

## Majors

### M1. New server-wide read ceilings let one free account shut design reads for everyone
- The release puts design lists, design reads, validation and manifests under ceilings counted per
  second for the whole server: `design: 150, validate: 15, manifest: 60`
  (`server/read-budget.js:27`). The count is taken before the caller's own budget is checked
  (`:90`), so requests that are themselves refused still spend it, and an MCP POST may carry 100
  calls for one unit of the `mcp` limit (`server/api.js:196`, `server/limits.js:17`).
- Measured (`scripts/a8-ceiling.mjs`, `ev/a8-ceiling.txt`), an honest visitor reading once a
  second from a fresh address each time:

      quiet server:                                        list 10/10, design 10/10, validate 10/10
      ONE account, ONE address, 3 MCP POSTs a second:      list 0/20, design 0/20, validate 0/20 (503 overloaded)
      no account, 110 IPv6 /64s of one /56, 170 GETs/s:    list 0/20, design 0/20 (503 overloaded)

  Both floods stay inside every documented per-address and per-account limit. The first is 66
  POSTs in 22 s; the second is one home IPv6 prefix.
- What people see: the factory falls back to the founder's files, so FOUNDER still lists
  (`ev/refused/factory-503.png`); MINE and ALL are empty, a player's own designs do not open, the
  test range and render page fail for player designs, and every agent's `design_get`,
  `design_list` and `design_validate` answers `overloaded`. Saves are not affected.
- Live has no ceiling here and a design read costs it microseconds, so this is new with the
  release. It needs no skill and leaves nothing to clean up; suspending the account stops the
  first form only, and only once `ADF_ADMIN_KEY` is set on live.
- Fix: count a read toward its ceiling only after the caller's own budget admits it, drop the
  `design` ceiling (cached reads are already bounded by the millisecond budget), and refuse MCP
  batches or count each message.

### M2. The callsign filter refuses ordinary names, and says they are taken
- `server/input.js:44-65` refuses any word within one edit of `founder`, `admin`, `official`,
  `staff`, `spacex` or `elon`, after folding digits to letters.
- Measured (`ev/a5-names-mcp.txt`): refused with 409 `name_taken`: **Space Cadet, Deep Space,
  Spacey, Leon, Elton, Melon, Armin, Stuff, Staff Sgt, Eon, Rounder, Elan Vital**. Accepted:
  Moderator, Support, System, NASA, AdFuturum, SpaceX2026, xFounderx.
- The sign-up form is the first screen. In a Mars game "space" is among the likeliest words in a
  callsign, and the answer sends the player hunting for a free variant that does not exist.
- Existing accounts are not affected: sign-in does not run the filter (I signed in as "Space
  Cadet" and "Leon", made on live code, after the upgrade).
- Fix: match the reserved words exactly after folding (no edit distance), add `moderator`,
  `support`, `system`, `adfuturum`, and answer `bad_name`.

### M3. The new design rules are not told to the player or the agent, and a full account has no way out
- **Agent.** Over MCP an unknown field answers the bare text `unknown_design_field`; the field
  path that HTTP returns is dropped (`server/mcp.js:55`; `ev/a5-names-mcp.txt`). Agents add `id`,
  `notes` or `description` to parts as a matter of habit. The 61 KB `guide` says nothing of
  unknown fields, the 32 KiB limit, the quota or the name rule; "Rover #2 (v1.1)" and
  "R/V Explorer" answer `bad_design_name`.
- **Browser.** The paste box checks with the client's own `computeDesign`, which ignores unknown
  fields, so SAVE lights; the server then refuses and the box says `NOT SAVED` with no reason
  (`client/src/scenes/factory/index.js:1010`; `ev/refused.txt`, `ev/refused/paste-*.png`). At the
  quota the same line would say `NAME TAKEN` (any 409).
- **Pictures.** Cold previews are capped at 6 a minute per account and 24 for the whole server
  (`server/limits.js:16`). One honest agent saving every 5 s got pictures on saves 1 to 4 and
  `iso preview unavailable, side preview unavailable` on saves 5 to 8 (`ev/a9-agent-loop.txt`).
  Twelve saves a minute, across all players, is the whole site's allowance; five addresses with
  no account spend it (`ev/a2-previews-paced.txt`). On live every save came back with pictures.
- **Quota.** 200 designs or 4 MiB an account (`server/input.js:11`). Neither the factory nor MCP
  can delete a design (no `DELETE` call in `client/src`, no delete tool in `tools/list`), so an
  agent that names its versions v1, v2, ... ends at `design_quota` and only a hand-made HTTP
  `DELETE` frees it.
- Fix: put `field` in the MCP error text; add the rules to the guide; map the three codes to
  two-word labels in the paste box; add `design_delete` to MCP; lift cold renders to about 20 a
  minute per account and 120 for the server (two renderers do that many).

### M4. One IPv6 /48 still closes sign-up for the hour and takes a site's streams (partly closed)
- Round 1's attacks no longer work: 40 IPv4 addresses made 600 accounts, then met
  `signup_full`, and a visitor from a fresh address still got an account
  (`ev/a3-signup.txt`); 70 /64s holding 8 streams each got 140 of Jezero's 256 and a fresh viewer
  still got a stream (`ev/a7-streams.txt`).
- Both pools count IPv6 per /56 (`server/limits.js:56-70`, `server/world-stream.js:12`). A /48 is
  256 of those and is free from a tunnel broker. Measured after the first flood: 379 more accounts
  in 30 s, then `429 signup_full, Retry-After 3450` for fresh IPv4 and IPv6 visitors alike. For
  streams: 114 more from one /48 filled Jezero; a fresh viewer got `503 streams_full`.
- The stream half is soft now: a refused viewer polls the machine snapshot every 5 to 6 s and
  tries the stream again after 60 to 75 s (M-table below). The sign-up half is not: the door is
  shut until the top of the hour, and 1,000 accounts an hour at 4.4 MB each is 4.4 GB an hour of
  designs with no server-wide ceiling or free-disk check (11 days to fill the disk; visible in
  `/api/admin/stats`).
- Side effect for honest people while a flood runs: a carrier address gets 5 sign-ups an hour
  (12 phones in turn: 5 made, 7 `signup_full`).
- Fix: give the reserve to IPv4 and IPv6 separately and count IPv6 newcomers per /48 as well; add a
  refusal when the data disk is under a set free space.

## Minors

1. **Deploy notes are prose, and one line is wrong for live** (`docs/API.md:736-752`). They are
   correct in substance (I followed them). Missing: the commands (steps 1 to 4 and 6 of the
   previous release apply; steps 5 and 7, `ADF_TERRAIN_REBASE=reset`, must NOT be repeated, and
   the note should say so in those words); "the existing private environment file" does not exist
   (the live unit has only `Environment=` lines), so moderation needs a new `EnvironmentFile=` and
   "no unit changes are needed" is true only without it; no line on what to check after the start
   (`node tools/deploy-smoke.mjs 4310 <dir>` passes on the candidate over upgraded data:
   `ev/smoke/`); no line that a restart drops streams and resets every limit.
2. **Rollback makes drafts public again**, including ones saved under the new promise, shows
   hidden designs and lets suspended accounts sign in (measured; the notes say the first and
   imply the rest). Say all three.
3. **MCP batches still multiply by 100**: 100 `guide` calls, 6.3 MB back, one unit of the limit
   (round 1 minor 6; now also the lever in M1).
4. **Hide is by content.** The owner of a hidden design changed one colour digit, saved under the
   same name and published again (`ev/a6-drafts.txt`). Suspend is the answer for a repeat; a
   suspended person can make a new account at once. Fine for now; write it in the notes.
5. **Designs deleted before the upgrade stay readable by id** if they were published and are
   still on someone's ship: the new read rule drops the `active` test
   (`server/storage.js:239`) and old deletes left `published = 1`. Live has no such player row
   today (only the founder's four retired designs, which are meant to stay readable).
6. **Account event streams: 256 for the whole server**, 5 an account, 50 an address
   (`server/events.js:48-49`). By reading, 52 free accounts from six addresses hold them all;
   honest players then lose live updates of what their agent saves (the client retries).
7. **IPv6 /56 groups lump mobile subscribers.** Carriers hand each phone a /64; up to 256 unrelated
   phones share a /56, so they share two streams (then polling), five reserved sign-ups an hour and
   one password hash at a time (six sign-ups at once from one address: one made, five
   `429 rate_limit`, Retry-After 1).
8. **A drag in the upper third of a ground view moves the camera a long way**: 100 px at 36% of
   the screen height took the whole Jezero base off screen (`ev/touch/sheet-jezero.png`, frames 3
   and 4). It follows from holding a far ground point; worth one look on a real phone.
9. **One desktop drag late in the Jezero arrival flight did not hold** (70 px away after 114 px,
   camera still moving after release: `ev/touch/sheet-desktop-jezero.png`,
   `ev/touch/desktop-run1-unsettled.log`). A drag 1.5 s into the flight did stop it (7 px). Not
   reproduced a second time; the host was at load 40.
10. **Published previews cannot be cached**: every preview answers `private, no-store` (was
    `public, max-age=3600`). Right for drafts, a cost for link cards later.
11. **Withdrawn cargo logs a 404 in the console on each visit** (`GET /api/designs/<id>` for the
    placeholder). Harmless noise.
12. **Docs.** `design_hidden` (403), `no_account` (404) and `Too many event streams` (429) are not
    in the error table of `docs/API.md`.
13. **Long engine steps are logged, not fixed**: 39, 62 and 127 ms `finish` steps at Korolev in my
    short runs (`ev/rehearsal-new-1.log`). The log line works.
14. **No CSP or HSTS** (as the authors say); `nosniff`, frame denial and referrer policy are on
    every response I asked for, static files and 404s included.

## Round 1 blockers and majors

| Round 1 finding (who) | Now | Evidence |
| --- | --- | --- |
| One account fills the disk through design saves (all three, B1) | **closed** for one account: 1.9 MB field 413, unknown fields 400, 32 KiB a design, 90 saves of 31.5 KB then `design_quota`, database +4.4 MB. No server-wide ceiling (see M4) | `ev/a1-storage.txt` |
| Previews of any size, kept for ever, no account (fable B2, opus B1) | **closed**: 110 sizes of one design made one file; three sizes; cache held at 26 files; cold renders capped (too tightly, M3) | `ev/a2-previews-paced.txt` |
| Design reads, cold previews, stream catch-up outside the read budget (sol B2) | **closed**, with the overshoot in M1 | `server/api.js:89-102`, `ev/a8-ceiling.txt` |
| A few dozen addresses close sign-up (fable M1, opus M1, sol M2) | **partly**: 40 IPv4 addresses no longer do; one /48 does | `ev/a3-signup.txt` |
| 64 addresses take a site's streams; 512 ceiling (fable M6, opus M2) | **partly**: round 1 attack fails; one /48 fills a site; refused viewers poll every 5 to 6 s (checked in the browser) | `ev/a7-streams.txt`, `ev/streams/log.txt` |
| Unpublished designs public; no moderation; thin reserved names (fable M4, sol M1) | **closed** for drafts (404 on list, read, preview, validate, load, publish, MCP, render page, for a stranger and for another player; cached picture of a draft still 404 for others). Moderation works with the key, 404 without it (staging), 401 for a wrong key or a player's session, FOUNDER cannot be suspended. Names: overshoot (M2). Live has no key yet | `ev/a6-drafts.txt` |
| Public address does not survive a reboot; ngrok (fable M2, opus M3) | **not in this release** (both units still transient and running) | `systemctl --user list-units` |
| Working tree in RAM, no git (opus M7, fable M2) | **partly**: tree on disk; no git | |
| No database backup of its own (opus M8, sol M3) | **closed**: hourly, 72 kept; the 20:00 file started both servers in my rehearsal | `ev/rehearsal-*.txt` |
| Launch window closes with nothing behind it (fable M3, opus M4, sol M5) | **partly**, outside this release: moved to 10 December; still no route to move it, nothing lands | `/api/world` |
| Engine steps block the thread (opus M5) | **partly**: logged over 20 ms | `server/world-timing.js` |
| First screen is a form; no cue (fable M5, opus M6, sol M4) | **not in this release** (link card added: `og.jpg` 1200x630 served, tags in `index.html`) | |
| Fleet stalls (fable M7, opus M9); price leaves out shipping (fable M8); base energy budget (sol M6) | **not in this release** | |
| Mechanics check: no publish in the browser; sign-out kills the agent key; stats overlap at 390 px; feed reopens 35 times a tour; no way in to the factory at Starbase | **closed**, all five | `ev/flow2/*.log`, `ev/streams/log.txt` |

## What held up

- **The upgrade.** Live code on a copy of the 20:00 backup; I added four accounts (two with
  names the new filter refuses), drafts, a published design, a design with unknown fields, one of
  100 KB, one with an HTML name, cargo of six designs including one its author then deleted, and
  an agent key. Candidate started on that data with no flag and no warning: every row of
  `players`, `agent_keys`, `ships`, `ship_cargo`, `designs`, `design_owners` the same before any
  write; old sessions and the old agent key work; all four sign in; the manifest is identical
  (`ev/rehearsal-b.txt`). All 106 designs used by placements, the engine, the seeds or cargo read
  for a visitor, except the three drafts, as intended. Old designs that break the new rules stay
  readable, loadable and publishable; saving them again is refused with the field named.
- **The rollback.** Live code started on the upgraded database with designs, a hidden design and
  a suspended account made by the candidate: everything there, integrity ok; then the candidate
  again, moderation state intact (`ev/rehearsal-c.txt`).
- **Tests.** `npm test` 182 of 182, none skipped; `check-v2` 40,606 checks, none failed
  (`ev/npm-test.log`, `ev/check-v2.log`; data on disk, not `/tmp`).
- **The client, played** on staging at 390x844 with touch and at 1280x800 with a mouse
  (`ev/flow2/`, `ev/journey/`): create an account on the form, Starbase, the FACTORY action, own
  draft, PUBLISH (server confirms, line reads PUBLISHED), load own and another's design, ship
  view, the other player withdraws theirs and a labelled box stands in for it, AGENT with CLAUDE
  and JSON copies (the JSON parses and names the right URL), sign out, the agent key still
  answers, the old session does not, sign in again, AGENT offers NEW KEY instead of piling one up,
  a draft on `/render.html` drawn for its owner and "design not found" for a stranger. No stat
  over a button and no button off screen at 360, 375, 390, 412 or 430 px; four actions take a
  second row at 360 (`ev/flow2/sheet-mobile-a.png`). No console error other than the 404 in
  minor 11. Every route loads on both viewports with no failed request.
- **Touch, measured from the pictures** (a patch of the picture under the finger, found again
  after the gesture; 1 px resolution; `ev/touch/mobile.log`). Mars and Earth globes: pinch 0 to
  1 px at both fingers, drag 1 to 5 px after 100 px where the patch stays readable, and the
  marker grabbed near Jezero ended under the finger. Jezero: drag 3 px after 114 px, pinch 1 px
  at both fingers, a 35 degree twist turned the view 35.0 degrees, two fingers up tilted it from
  -12 to -2 degrees. Starbase: drags 5 to 9 px, pinch 3 to 5 px, twist 35.0 degrees, tilt -16 to
  -5 degrees. No coasting after release anywhere. The page never zoomed or scrolled
  (`visualViewport.scale` 1, `scrollY` 0 after every scene). I cannot confirm the authors' 0.01
  px; I can say nothing slips by more than a few pixels except near the horizon, where the hold
  fades by design (10 to 32 px after 100 px with the camera within 5 degrees of level).
- **Mouse, same method** (`ev/touch/desktop.log`): with the camera at rest a left drag held the
  ground to 0 and 8 px at Jezero and 1 px at Starbase; the wheel moves in toward the cursor; a
  right drag to the right turns the view the same way in both scenes (-45 and -28 degrees), which
  was the touch review's third major. Starbase alone coasted 26 px after one drag in the upper
  half.
- **The stream refused, in the browser** (503, 429): the base draws, the tour works, machine
  snapshots are asked every 5.2 to 6.4 s, the stream is tried again once after 69 to 76 s, no
  error but the refused request. With the stream allowed, a tour of eight places opened nine
  streams (one a place; the mechanics check counted 35).
- **Fail-soft in the factory.** With every design read refused the factory still lists and draws
  the founder's designs from files and does not retry in a loop (2 requests in 26 s).
- **Honest reads.** A factory visit costs 4 reads and 1 a design opened, against 120 a minute an
  address; Mars and Starbase cost none of that budget.

## What I could not check

- A real phone, WebKit, Firefox. Everything is headless Chromium on software GL with the host at
  load 15 to 47.
- That polled machine positions reach the screen: my picture comparison did not tell polling
  from no feed at all (pixels change either way). By reading, the poll uses the same read that
  places machines when the stream is live (`client/src/scenes/mars/machines.js:405-478`).
- The legacy keys of the three real players (only hashes exist); their rows are unchanged.
- Which address Cloudflare's tunnel hands the live process; all limits here were measured with
  `X-Forwarded-For` on my own servers.
- The 200-design count limit and the account event stream ceiling (read, not run).
- Provider sign-in; the upgrade under load; anything on live beyond the unit file and backups.

## Left behind

On staging: five test accounts (`f2…`, `f2…o`, `fr…`), a few designs, two agent keys. Nothing on
live. My servers are stopped and `data/` beside this file is deleted; `tree/` is a copy of the
candidate with `node_modules` linked. Two slips, both mine and both harmless to others: I stopped
one of my own test runs with `pkill -P <pid of my own timeout>` (children of my own process, no
pattern match); and my live-code server from the rollback rehearsal was still running on the same
database file while I started the candidate on it again, because I had saved the wrong PID. The
upgrade and the rollback themselves each ran with one server on the file; only the last
"forward again" check had two. I found both processes by their working folder and data folder
and stopped them by PID.
