# Ad Futurum, live build of 2026-11-27: council review (fable)

Reviewed: the tree in `/srv/workspaces/personal/scratch/2026-11-25-new-project-idea-let-s-5d41ed0a`
(identical to `/tmp/adf-r2/merge` and `/tmp/adf-r2/staging` except PLAN.md), the live unit
`adfuturum` on 4310 (plain GETs only), staging on 4311, and my own servers on 4430/4431 from a
private copy. Scripts are in `scripts/`, evidence in `ev/`, both beside this file.
Paths below are relative to the project folder unless they start with `ev/` or `scripts/`.

## Score: 5 / 10 for "fit to be live and public today"

It works, it looks good, and nobody can take an account or touch the world: founder mode keeps
every visitor out of the engine, accounts are carefully built, a crash loses nothing, and I got
no console error on any route. It is not fit for a public post yet. Anyone can fill the host's
disk in hours (two ways, one of them without an account), one person can close sign-up for
everyone, there is no way to remove abuse, the public address does not survive a reboot, the
launch window shuts in five days with nothing behind it, and the link opens on a password form
instead of on Mars. None of these is deep; the first five are days of work, not weeks.

2 blockers, 8 majors, 18 minors.

## Blockers

### B1. Any free account can fill the host's disk through design saves
- A design is stored with every field it carries, known or not, up to 2 MB
  (`server/input.js:4`, `:94`; `shared/design.js:323` checks the fields it knows and ignores the rest).
  There is no limit on designs or bytes per account (`server/storage.js:184`), only 60 writes a
  minute per account and 120 per address (`server/limits.js:15`).
- Measured on my server: 55 saves of a rover with a 1.9 MB `notes` field, one account, all 200,
  worst 33 ms each. Database 3.1 MB to 45 MB plus a 110 MB log, in under two seconds
  (`scripts/bigdesign.mjs`; output in the Evidence log, E1). At the allowed rate that is about
  7 GB an hour per account and 14 GB an hour per address. The live disk has 1.1 TB free and is the
  same disk the rest of the `operator` host lives on.
- The same test filled admin's quota on `/tmp` and broke writes for every agent on the host for a
  moment, which is how cheap it is.
- The stored text is also served back to anyone (`GET /api/designs/:id`), so the site hosts 2 MB of
  arbitrary content per request under adfuturum.space.
- Fix: reject unknown fields (or strip them before hashing), cap a design at about 64 KB, and give
  each account a ceiling on designs and stored bytes; add a free-disk check that refuses saves.

### B2. Anyone, signed in or not, can make the server render and keep pictures without end
- `GET /api/designs/:id/preview.png?view=&w=&h=` needs no account. Width and height are each 1 to
  1600 (`server/input.js:8`, `:72`) and are part of the cache file name
  (`server/previews.js:99`): 12.8 million different pictures for one design, each rendered by a
  headless Chromium on the host and kept for ever in `data/previews`. Nothing is ever deleted.
- Measured: 110 different sizes of one design from one address, all 200, in 16 s
  (E2). A 1600 x 1600 picture is about 106 KB, so one address at its 120 a minute writes about
  18 GB a day and keeps two software-GL renderers busy; the limit is per address group and an
  IPv6 /48 holds 65,536 of those. Real previews (the agent's `design_save` pictures) queue behind
  it and fail with 503 once six are waiting (`server/previews.js:8`).
- Fix: three fixed sizes (or snap to a short list), a cap on the cache with oldest-first
  deletion, and a global ceiling on renders a minute.

## Majors

### M1. One person can close sign-up for everyone, hour after hour
- Sign-up stops for all at 1,000 an hour (`server/limits.js:10`, charged at `server/auth-api.js:48`
  before the account is made). One address group may make 30 a minute.
- Measured: 40 addresses made 999 accounts in 56 s; the next visitor, from a fresh address, got
  `429 signup_full` with `Retry-After: 2037` (E3). Repeating it at the top of each hour keeps the
  door shut, and leaves 24,000 accounts a day, each holding a Season 1 ship at Jezero.
- A restart forgets every counter and lockout (they are in memory), which is documented but means a
  deploy re-arms every limit.
- Fix: no global hard stop. Past a threshold ask for proof (a provider sign-in, a captcha, or a
  cost per address that rises), and decide whether a password-only account gets a ship at all.

### M2. A reboot takes adfuturum.space down and it does not come back
- `adfuturum.service` is enabled and lingering is on, so the game returns. The Cloudflare tunnel is
  not a unit file: `systemctl --user cat adfuturum-tunnel` shows
  `/run/user/1001/systemd/transient/adfuturum-tunnel.service`, made with `systemd-run`, with the
  tunnel token in its environment. `/run` is memory. After a reboot or a restart of the user
  manager there is no tunnel and nobody is told. The ngrok unit is the same.
- Also lost in a reboot: all of `/tmp/adf-r2` and `/tmp/adf-r3` (1.9 GB: staging and its data, every
  review report, map and picture that PLAN.md points to, the `fleet-<site>.json` inputs
  `tools/base/regen.sh` needs). The code is safe only because live on `/srv` happens to equal the
  `/tmp` tree today; the next round's edits will exist only in memory, with no git.
- Fix: write the tunnel as an enabled unit with the token in an `EnvironmentFile` (mode 600);
  `git init` in the project folder and commit; move the working tree off `/tmp`.

### M3. In five days every ship load is refused and nothing follows
- The launch window is made once, at the first start, as now + 7 days (`server/storage.js:115`),
  and every cargo, mode or destination change is refused after it (`server/game.js:184`).
  Live: `closes_at 2026-12-03T01:21:13Z` (E4). Starbase counts down to it (`T-5D ...`).
- Landing is not built, and there is no route or tool to move the window; after it the factory's
  LOAD answers `Closed` for every player for good.
- Fix: decide the real date; until then extend `world.closes_at`, and add an owner route for it.

### M4. No way to moderate, and "publish" hides nothing
- Callsigns: only `founder`, `admin` and `spacex` are reserved, exact match
  (`server/input.js:40`). `F0UNDER`, `SpaceX Official` and `Elon Musk` all registered (E5).
- Design names are 48 characters of any text and go into every player's ALL list; a published
  design named `<b>ANY TEXT</b> ☠ shown to every player` listed first, above the founder's (E5).
  The client never builds HTML from text (no `innerHTML` anywhere in `client/src`), so this is
  abuse, not script injection.
- There is no owner tool to remove a design, rename or suspend an account: only SQL by hand.
- Unpublished designs are public: `GET /api/designs` lists them with `"published": false`, and
  `GET /api/designs/:id` returns the whole design to anyone (`server/storage.js:198`, `:206`;
  E6). Today no live player has a design, so nothing has leaked yet.
- Fix: list and serve unpublished designs to their owner only; an owner route to hide a design
  and suspend an account; a wider reserved list and a similar-name check.

### M5. The link does not open into the world
- DESIGN.md sections 0 and 9b: "the link lands in spectate mode, no login". The bare link shows a
  callsign and password form with ENTER lit, SPECTATE third, and NO RECOVERY under it
  (`client/src/main.js:436`; `ev/flow/mobile-01-landing.png`). Nothing says what this is.
- After SPECTATE a stranger gets four planet names and no cue. I reached Jezero in 23 s by
  tapping MARS then JEZERO because I knew to (`ev/flow/mobile.log`).
- Fix: open straight into the flight to Mars as a spectator; keep SIGN IN in the corner.

### M6. Live machine reads fail for everyone under a small crowd, honest or not
- Limits are sized for the server, not for an audience: 512 streams a site and 768 in all, 8 per
  address group (`server/world-stream.js:15`), 50 stream opens a second, 60 `changes` a second
  (`server/read-budget.js:27`), 250 ms a second of reads for all (`:21`), 120 reads a minute and
  12 presence beats a minute per address (`server/limits.js:18`, `:20`).
- Measured: 64 address groups holding 8 streams each took all 512 of Jezero's slots in about
  25 s; the next viewer, from a fresh address, got `503 streams_full` (E7). Opened faster than
  50 a second, every other open in that second, mine or a stranger's, got `503 overloaded`.
  An arrival costs 3.8 to 5.1 ms of server CPU (E8), so the budget admits about 50 arrivals a second.
- The client fails soft: machines park where the layout puts them and it tries again later
  (`client/src/scenes/mars/machines.js:353`). So the cost is that the working fleet, the thing this
  deploy added, stands still exactly when a post brings a crowd, or when one person with a few
  dozen IPv6 /64s wants it to.
- Carrier NAT: the ninth viewer behind one IPv4 address gets no stream; staging answered
  `429 /api/presence` to my browser because three reviewers shared 127.0.0.1 (`ev/journey/mobile.log`).
- Fix: serve the regional snapshot as a file cached at Cloudflare for a second or two and let
  viewers poll it; keep streams for signed-in owners. That is also what DESIGN 9b asks for.

### M7. The founder fleet winds down, and half of it never moves
- `node tools/machines/check.mjs` on my copy: `FAILED: 13`, the same count as stated, the same
  kinds (eight idle from 90 to 1,297 minutes, three `no_soil`, two `no_path`). Not worse in number.
- Worse in what a visitor sees. Over the simulated sol the average machine drives or works 34% of
  the time at Jezero and 28% at Korolev; 26 of the 80 have no program at all and 8 more work under
  a tenth of the sol. At the end of the sol 21 of 41 are running at Jezero and 16 of 39 at Korolev
  (E17). Graders that reach grade stop for good (`stopped: at_grade` for 76 to 93% of the sol), so
  each day after the deploy there is less to watch. The place the HUD calls PAVERS shows an empty
  slab most of the time (`ev/mars/m-jezero-14h-place3.png`): pavers charge 75% and sinter 9 to 10%.
- The engine itself held: soil balanced to a litre at both sites (1,923.13 and 1,394.85 m3 cut,
  0.0000 unaccounted), charging stayed inside generation, and all 80 machines came out identical
  under three ways of stepping with two restarts (E14).
- One number to chase: the same run logged a longest scheduler step of 1,020 ms against the
  "15 ms" in docs/WORLD.md. The host was at load 60 to 90, so this may be the process being
  descheduled; it needs one quiet run to rule out a real stall of the event loop.
- Fix: the fleet round as planned, plus a rule that a machine whose job is done takes the next job
  on a list, and a `check.mjs` gate on "share of the fleet moving" as well as on stalls.

### M8. The price on screen leaves out 96% of the cost
- `cost_J` is embodied energy only (`shared/design.js:755`). Shipping at 5 GJ/kg is computed
  (`:756`) and never shown or summed in a manifest. The Pup shows `COST 42.8 GJ`; landed it is
  42.8 + 222 kg x 5 GJ/kg = 1,153 GJ. For a game "priced in joules" where mass to Mars is the
  scarce thing, the headline number is off by 27 times.
- Fix: show landed cost (or both), and total it per ship.

## Minors

1. **Backups.** No backup of `data/adf.db` is scheduled by the project (PLAN's B1 promised daily).
   The host's hourly whole-machine snapshot does cover `/srv` (state ok, last run 17:02 UTC, off the machine), but
   it copies a live SQLite file and its log at different instants and no restore of the game from
   it has been rehearsed. Three hand-made copies sit on the same disk. Fix: a timer that runs
   `VACUUM INTO` hourly, keeps a week, and one rehearsed restore.
2. **Power loss.** `synchronous=NORMAL` with checkpoints only past 4 MB of log
   (`server/storage.js:22`, `server/world-wal.js:18`): commits since the last checkpoint are not
   on disk. On live the log refills in about five minutes, so that is the window. A killed process
   loses nothing (tested, E9). Fix: `synchronous=FULL` for account and cargo transactions, or
   accept and write it down.
3. **Database growth is ten times what PLAN states.** Live grew 13.61 to 15.08 MB between 17:20 and
   17:43 UTC (about 90 MB a day) against "7.4 MB a sol". It is stored ground tiles (about 11 KB
   each), bounded by the area worked, not a leak; events are pruned (1,741 to 1,897 rows over nine
   minutes on my server). Watch it.
4. **A second public door.** `adfuturum-ngrok` still exposes 4310 outside Cloudflare. Stop it.
5. **No security headers** on any response (no CSP, `X-Content-Type-Options`, frame rule, HSTS;
   `curl -sI https://adfuturum.space/`). Low risk today (bearer tokens, no cookies, no HTML built
   from data); add them before provider sign-in is switched on.
6. **MCP batches multiply every count by 100.** One POST may carry 100 calls
   (the SDK's cap); 100 `guide` calls returned 6.3 MB in 121 ms for one unit of the `mcp` limit
   (E10). Fix: refuse arrays, or count each message.
7. **Lists do not page.** `GET /api/designs` returns at most 100, newest first, with no cursor
   (`server/input.js:69`); the factory asks for 50 of "mine" and 100 published
   (`client/src/scenes/factory/data.js:81`, `:93`). The 101st published design pushes the oldest
   out of ALL for good.
8. **Static files bypass the CDN.** `/content/season0/*.json` (464 KB site file, 45 designs) is
   `max-age=0`, `cf-cache-status: DYNAMIC`; `jezero-detail.bin` is 2.1 MB with no compression
   (E11). Each Mars visitor makes about 56 requests and 4.3 MB to the one Node process.
9. **Credits and licence.** The OpenStreetMap credit (ODbL asks for it where the map is shown),
   the NASA credits and the "not affiliated with SpaceX" line are only in README.md; nothing on
   screen. No LICENSE file; README still says "No licence has been chosen yet" and "Sign-in is a
   callsign only". No public repository exists, so "open source" is not yet true.
10. **No share picture.** `client/index.html` has `og:title` and `og:description` only; a post on
    X shows a bare link (DESIGN 9b asks for a preview image per design and ship).
11. **Test range at night.** The machine is nearly black on dark ground and nothing shows where
    the stick is until the screen is touched (`ev/flow/mobile-17-test-range.png`). 181 to 191 draw
    calls there against 26 to 42 on the base views.
12. **The countdown has no label** (`T-6D 12:57` under EARTH / STARBASE) and is absent from the
    solar system view where DESIGN 1c puts it.
13. **Docs that disagree with the code.** AGENTS.md: working tree `/tmp/adf-r2/merge`, "only
    `/api/catalog` and `/api/designs/validate` exist", round-2 ownership table.
    `client/src/main.js:2` cites `docs/ARCHITECTURE.md`, which does not exist. docs/API.md says the
    client does not call the placements route; `client/src/scenes/factory/data.js:71` does.
    DESIGN.md still has the starting balance, ten ships and light delay that PLAN overruled. The
    unit's description says "preview ... tailnet-only".
14. **Tests that pass by not running.** `server/test/live-migration.test.js:12` skips unless
    `/tmp/adf-r2/stageb-data/live-copy` exists; the browser comparison skips without the browser
    range. 45 files under `tools/` write to or read from `/tmp/adf-*`. The client has no unit tests.
15. **`dist/` keeps every old bundle** (three `mars-*.js`, two `starbase-*.js`, two `factory-*.js`):
    harmless, 11 MB, but it shows `rsync --delete` of `dist` is not really a clean build.
16. **Generated content with a long hand-run chain.** `content/season0/site-*.json` (39,000 lines
    each) comes from `tools/base/regen.sh` over about ten scripts, some in `v1`/`v2` pairs
    (`works.mjs`/`works2.mjs`, `layout.py`/`layout2.mjs`, `gen.mjs`/`gen-v2.mjs`,
    `render.mjs`/`render2.mjs`); 20,000 lines of tools against 15,000 of server and shared code.
    `server/world.js` is 1,949 lines in one closure.
17. **Password guessing can starve sign-in.** scrypt runs four at a time with 64 waiting, then
    `503 busy` (`server/auth.js:65`); about 40 addresses at the allowed 60 a minute hold all four.
18. **`/tmp` is full.** It is a 30 GB RAM disk at 80%, mostly other projects' files, and admin's
    quota on it is spent: my 150 MB test made writes fail for every agent. Staging's database and
    the round's working tree live there.

## What held up

- **Accounts and tokens.** Hashed tokens, scrypt with a same-cost miss, session and key scopes,
  one-use stream tickets, PKCE on providers, admin routes 404 without a key (live: `404` on
  `/api/admin/stats` and `/api/admin/world/...`; `ADF_ADMIN_KEY` is not in the unit). I found no
  way to act as another player or to reach the engine: founder mode refuses every command before
  reading a body.
- **Crash and restart.** `kill -9` on my server mid-run: account, session, a saved design and three
  pieces of cargo all there after restart, `integrity_check ok`, no foreign-key errors, the fleet
  resumed with a new epoch (E9).
- **Migration.** Today's release on a copy of the pre-deploy backup: 4 players, 3 keys, 3 ships
  before and after, 1,449 things seeded, integrity ok, start in about a second (E12).
- **Live is quick under load.** With the host at load 60 from three reviewers, live answered
  `/api/world` and a regional snapshot in about 1 ms; 56 s of CPU in 80 minutes of uptime.
- **Design compute is bounded.** 600 parts worst case about 100 ms cold, 10 to 15 ms warm; packing
  240 awkward pieces 3.5 ms. Six addresses flooding `validate` at the allowed rate left a
  bystander at p50 1.2 ms, p95 21 ms (E13).
- **The client.** Every route on a 390 x 844 touch viewport and on 1280 x 800: no console error, no
  failed request, no dead end (`ev/journey/*.json`). A stranger's path by taps (spectate, Mars,
  Jezero, Starbase, factory, LOAD as a spectator, create an account, load twice, ship view, agent
  key, test range) ran end to end in 241 s on software GL with nothing in the console
  (`ev/flow/mobile.log`).
- **The pictures.** Starbase, the factory hall, Korolev by day, Jezero by day and by night, and above
  all the landing zone with a ship unloading are good and hold on a portrait phone
  (`ev/journey/mobile-starbase.png`, `mobile-mars_korolev.png`, `desktop-mars_jezero.png`,
  `ev/mars/m-jezero-14h-base.png`, `ev/mars/m-jezero-14h-place2.png`). The descent shows ground and
  horizon all the way down (`ev/descent/descent-2.png`, `-3.png`).
- **No leak.** Four Jezero to Korolev round trips: 43, 43, 43, 42 geometries, 16 textures, heap flat
  after the second (E18). Drive, dig and dump work by keyboard and by the touch stick (E18).
- **The engine's core.** Same machines, plans and event numbers however it is stepped or restarted
  (E14); soil conserved to a litre over a sol and charging inside generation (E17); scheduler
  0.3% of a core for both sites.
- **Tests and content.** `npm test` 173 of 173 with none skipped; `check-v2` 40,606 checks, none
  failed (E15).
- **The numbers.** Mass, cost and performance come from `computeDesign()`; I checked the rotor
  thrust (momentum theory at 0.020 kg/m3), rolling range, the electrolyser (60 kW for 1.2 kg H2 an
  hour is 50 kWh/kg), Sabatier stoichiometry (2.4 kg CH4 from 1.2 kg H2), the data centre's
  radiator (87 m2 at 335 K) and the 5 GJ/kg shipping figure against first principles. They hold.

## The five things to do next, in order

1. Close the two disk holes (B1, B2): field whitelist and size cap on designs, per-account quota,
   fixed preview sizes with a capped cache. Half a day, and it is the only thing here that can
   take the whole host down.
2. Make the site survive a reboot and the code survive at all (M2): tunnel as an enabled unit,
   `git init` and first commit in the project folder, working tree off `/tmp`, stop ngrok, an
   hourly `VACUUM INTO` with one rehearsed restore.
3. Decide what happens on 3 December (M3) and move the window before it closes.
4. Sign-up and moderation before any post (M1, M4): no global hard stop, proof above a threshold,
   private drafts really private, an owner route to hide a design and suspend an account.
5. Open on Mars, not on a form (M5), and serve spectators from cached snapshots (M6); then the
   fleet round (stalls, charging, pavers) with an independent check.

## What I could not check

- A real phone: frame rate, memory, touch feel, X's in-app browser. Everything here is headless
  Chromium on software GL (slow frames expected, pictures judged by eye).
- Live under any write or load: by the rules, plain GETs only. Limits were measured on my own
  server with the same code and `ADF_TRUST_PROXY=loopback`; I did not verify which address
  Cloudflare's tunnel presents to the live process.
- A restore of the game from the host's machine snapshot.
- Provider sign-in (off: no credentials), WebKit and Firefox, the touch camera (skipped as asked).
- Whether the 1,020 ms scheduler step is real (see M7), and tile contents in the determinism
  run (I compared machine rows, event numbers and tile counts).
- Previews and saves on live (they write); the two disk findings are from my own server.
- The test range's dig rate against the engine's: a Badger took on 772 to 1,024 kg in my 25 s
  runs, but the headless frame clock is too slow to turn that into a rate I would stand behind.

## What I left behind

On staging: one test account (`rv` plus six letters) with two Pups on its ship and one agent key.
Nothing on live. My servers on 4430 and 4431 are stopped and their data is deleted; `tree/` is a
copy of the code with `node_modules` linked to the live folder's, kept so the scripts run.

## My own slip

I ran one `pkill -f "scripts/determinism.mjs"` against the brief. It matched only my own script
and its shell (I checked the process list straight after: the other reviewers' servers and
journeys were untouched). Everything else I stopped by PID.

## Evidence log

All on my own server (port 4430, production mode, `ADF_WORLD=founder`, `ADF_TRUST_PROXY=loopback`,
addresses given by `X-Forwarded-For`) unless it says live or staging.

**E1. Design storage, one account** (`B=http://127.0.0.1:4430 node scripts/bigdesign.mjs 55 1900000`)

    before [ 3067904, 2529712 ]            (adf.db, adf.db-wal, bytes)
    codes { '200': 55 } worst ms 33
    after [ 45232128, 110186496 ]
    /bin/bash: line 22: pwd: write error: Disk quota exceeded

**E2. Previews, no account, one address** (110 requests, `w=1401..1510&h=1600&view=top`)

    w=640 h=480 -> 200 29788B 0.61s     w=1600 h=1600 -> 200 106178B 0.16s     w=1 h=1 -> 200 87B
        110 200
    elapsed 16.2            115 files in data/previews afterwards, none ever removed

**E3. Sign-up ceiling** (`node scripts/signup-ceiling.mjs`: 40 addresses, 30 a minute each)

    { '201': 999, '429 signup_full': 1 } accounts made 999 in 56.5 s
    a new visitor from a fresh address now gets: 429 {"error":"signup_full"} Retry-After 2037

**E4. Live window** (`curl -s https://adfuturum.space/api/world`, 17:22 UTC)

    {"season":1,"window":{"opens_at":"2026-11-26T01:21:13.042Z","closes_at":"2026-12-03T01:21:13.042Z"},
     "now":"2026-11-27T17:22:05.548Z","players":3,"ships":{"jezero":3,"korolev":0},"presence":{"viewers":1,"agents":0}}

**E5. Names.** `POST /api/auth/signup` with `F0UNDER`, `SpaceX Official`, `Elon Musk`: three 201s with
tokens. A design saved and published as `<b>ANY TEXT</b> ☠ shown to every player`, then, with no token:

    GET /api/designs?published=1&limit=2
    mallory: <b>ANY TEXT</b> ☠ shown to every player | FOUNDER: Methane tank module

**E6. Unpublished designs are public.** Saved `secret rover`, not published; then from another
address with no token:

    GET /api/designs?limit=3 -> {"designs":[{"id":"8cc736bc88ab","name":"secret rover",...,"published":false,...
    GET /api/designs/8cc736bc88ab -> {"id":"8cc736bc88ab","design":{"format":"adf/0","kind":"vehicle","name":"secret rover","parts":[...
    live, same list: 45 designs, all FOUNDER and published (no player has saved one yet)

**E7. Stream slots** (`PORT=4430 node scripts/stream-hold-paced.mjs`: 70 IPv6 /64s, 8 streams each
from the snapshot's seq and epoch, 22 opens a second; and `stream-hold.mjs`, the same at about 300 a second)

    paced: opened 512 { '200 ': 512, '503 {"error":"streams_full"}': 48 }
           a new viewer from a fresh IPv4 address gets: 503 {"error":"streams_full"}
    fast:  '200 ': 196, '429 {"error":"too_many_streams"}': 22, '503 {"error":"overloaded"}': 412
           a new viewer from a fresh IPv4 address gets: 503 {"error":"overloaded"}

**E8. Cost per viewer** (`node scripts/viewer-cost.mjs 100 90`: snapshot, tiles, then a stream from the
snapshot's seq and epoch, as the client does; the host was at load 60 the whole time)

    idle before: 1.70 % of a core, rss 366 MB
    arrival of 100 viewers: 3.8 ms of CPU per viewer   (5.1 ms in an earlier run)
    100 streams held 90 s: 3.68 % of a core; 25.3 KB a minute per viewer; change frames 1402, clock frames 700, resets 0
    idle after: 0.20 % of a core

PLAN gives 0.38% of a core and 9.2 KB a minute for 100 viewers; I measured about ten times the CPU
and three times the bytes. Still cheap: about a third of a core for the 768 streams the server allows.

**E9. Crash.** After saving a design and loading three copies: `kill -9`, start again.

    before: seq 2021 things 13 epoch 4d1358c5-...      killed -9 3123419 at 17:31:07
    ad-futurum prod on http://127.0.0.1:4430
    cargo after crash: [["crash test",3]]
    after: seq 2021 things 13 epoch 0b8e92ae-...       integrity { integrity_check: 'ok' } fk 0

**E10. MCP batch** (`node scripts/mcp-batch.mjs`)

    batch x2000 guide (auth)       400  "Batch must not exceed 100 messages"
    batch x100 guide (auth)        200  request 8891 B -> response 6299391 B in 121 ms
    batch x100 design_list (auth)  200  request 9491 B -> response 2674391 B in 40 ms

**E11. Live transfer** (`curl -H 'Accept-Encoding: br, gzip'` through Cloudflare)

    101677 bytes enc=br cf=MISS    cc=public, max-age=31536000, immutable   /assets/constants-e5ygkwYa.js
    2097152 bytes enc=  cf=EXPIRED cc=public, max-age=14400                 /mars/jezero-detail.bin
      52674 bytes enc=br cf=DYNAMIC cc=public, max-age=0                    /content/season0/site-jezero.json

**E12. Migration on a copy of `/home/admin/adf-backups/2026-11-27-pre-bases/adf.db`** (port 4431,
`ADF_TERRAIN_REBASE=reset`)

    before: {"players":4,"keys":3,"ships":3,"cargo":0,"designs":24,"sessions":0,"pw":0,"legacy_unclaimed":3}
    after:  {"players":4,"keys":3,"ships":3,"cargo":0,"designs":49,"sessions":0,"things":1449,"integrity":{"integrity_check":"ok"}}

The three real accounts (bia, test, Prime) are legacy callsigns with no password, no cargo and no
designs of their own.

**E13. Design compute** (`node scripts/cpu-design.mjs`, `cpu-design2.mjs`, `validate-flood.mjs 6 20`)

    computeDesign 600 boxes 8.3 ms; 600 parts with stowed overrides, every pair tested: 101 ms cold
    packLoad bay 240 odd pieces 3.5 ms
    idle bystander ms { p50: '1.1', p95: '2.1' }
    under 6 addresses at <=2 req/s each: { p50: '1.2', p95: '21.1', max: '93.3' } validate codes { '200': 287 }

**E14. Determinism** (`node scripts/determinism.mjs 2`: both sites, two simulated hours from the
same start, stepped (A) every 10 s, (B) in ragged steps of 1 to 300 s, (C) ragged with the store
closed and reopened twice)

    A-10s             jezero seq 7800 tiles 369   korolev seq 7804 tiles 201
    B-ragged          jezero seq 7800 tiles 369   korolev seq 7804 tiles 201
    C-ragged-restarts jezero seq 7800 tiles 369   korolev seq 7804 tiles 201
    B-ragged machines differing from A-10s: 0
    C-ragged-restarts machines differing from A-10s: 0

Each machine's whole row (place, battery, load, plan with its times) was hashed: all 80 equal in
the three runs. The only number that differs is how many finished bites were still waiting to be
folded into stored tiles (21 to 24), which is flush timing, not world state. I compared tile
counts, not tile contents.

**E15. Tests and content checks** (my copy)

    npm test: tests 173, pass 173, fail 0, skipped 0, duration 51 s
    node tools/content/check-v2.mjs: 40606 checks, 0 failed (worst road 10.5% and 11.4% against a 12% limit)

**E16. The fleet now** (`B=http://127.0.0.1:4430 node scripts/fleet-now.mjs`, 15 minutes after start)

    jezero  {"machines":41,"with_program":29,"tally":{"waiting:receiver":3,"running":26,"idle (no program)":12}}
    korolev {"machines":39,"with_program":25,"tally":{"running":24,"idle (no program)":14,"waiting:receiver":1}}

**E17. A simulated sol** (`node tools/machines/check.mjs --out ev/machines`; full tables in
`ev/machines/check.md`, 1,130 s to run)

    | scheduler CPU | share of a core | turns | longest turn | longest step | events | event bytes | database growth |
    | 264.5 s | 0.298% | 42805 | 1020.6 ms | 1020.4 ms | 90472 | 99.2 MB | 19.0 MB |
    jezero soil  | 1923.13 cut | 1859.22 placed | 27.46 hoppers | 33.10 bins | 2.60 plants | 0.75 settlement | 0.0000 unaccounted |
    korolev soil | 1394.85 cut | 1338.71 placed | 31.28 hoppers | 16.55 bins | 8.01 plants | 0.30 settlement | 0.0000 unaccounted |
    ## FAILED: 13
    jezero  at the end {"stands":12,"running":21,"waiting":3,"stopped: at_grade":5}
            share of the sol driving or working: none 12 | under 10% 4 | 10-50% 12 | over 50% 13 | fleet mean 34%
    korolev at the end {"stands":14,"running":16,"waiting":2,"stopped: done":1,"stopped: no_soil":3,"stopped: at_grade":1,"stopped: no_path":2}
            share of the sol driving or working: none 14 | under 10% 4 | 10-50% 12 | over 50% 9 | fleet mean 28%

**E18. Client measurements** (staging, headless Chromium on software GL, host at load 60 to 90;
`ev/journey/mobile.json`, `desktop.json`, `ev/flow/mobile.log`, `ev/descent/log.txt`, `ev/drive/*.log`)

    route (390 x 844)   draw calls  triangles  heap    bytes fetched   console errors
    /  (form)                1           0      8 MB    1.72 MB            0
    #/space                 11       9,682     10 MB    1.72 MB            0
    #/space/mars             4      12,704     61 MB    5.03 MB            0
    #/starbase              43      64,559     27 MB    1.34 MB            0
    #/factory               23       6,186     19 MB    1.02 MB            0
    #/mars/jezero           26     136,821     81 MB    4.35 MB            0   (one 429 on /api/presence)
    #/mars/korolev          36     181,334     95 MB    2.19 MB            0
    test range (Badger)    181     180,624    131 MB

    a stranger by taps: form 0 s, solar system 2 s, Mars globe 10 s, Jezero 23 s (11.1 s of descent)
    globe to Jezero, frames at 2.0, 4.6, 12.4 s all show ground and horizon; ready at 25.3 s
    Jezero <-> Korolev, four round trips: geometries 43, 43, 43, 42; textures 16; heap 81, 93, 94, 90 MB
    desktop keys: 15 s forward 2.0 km/h 7.1 kW; dig 25 s LOAD 772 kg 38 kW; dump LOAD 0.0 kg
    touch stick:  15 s forward 3.5 km/h 11 kW;  dig 25 s LOAD 1024 kg 39 kW; dump LOAD 0.0 kg
