# Ad Futurum: council review of the live build (opus seat), 2026-11-27

I reviewed the live build at https://adfuturum.space, which runs from
/srv/workspaces/personal/scratch/2026-11-25-new-project-idea-let-s-5d41ed0a.
Its `server/` and `dist/` are byte-identical to the staging copy at
/tmp/adf-r2/staging (checked with `diff -rq`).

Evidence and scripts are under /tmp/adf-r3/council-review/opus/: `evidence/`,
`scripts/` and `shots/` (`m/` is the phone at 390x844 with DPR 2; `d/` is
desktop). Heavy and hostile tests ran only on my own server (port 4420, a
private copy of the tree, founder mode, `ADF_TRUST_PROXY=loopback`, so I could
give each test client its own `X-Forwarded-For` address).

On live I sent only plain GETs at human pace. On staging I made one account,
saved one design, loaded it, and then unloaded, deleted the design, revoked
the key and signed out. The account `opusrev41959` remains, because there is
no route to delete an account.

**Score: 5/10 for "fit to be live and public today".**

The core holds up. Accounts and tokens are well built, the engine is
deterministic and survives a crash, the migration is clean, and every scene
loads on a phone without a console error. But the build has one hole that
lets any visitor with an account fill the host's disk. Several other parts can
be shut for everyone by a handful of IP addresses: sign-up, watching the
machines, and the previews. The site also stops working on its own on
3 December, and a host reboot would take the public tunnel down.

**Incident caused by this review.** At 17:22:55 UTC my storage test wrote
about 100 MB of designs into /tmp and hit the admin user's /tmp quota (tmpfs,
shared by every agent and by staging). For about 10 seconds the staging
engine logged 54 `disk I/O error` from its scheduler and its commits. I
stopped my server and deleted my data straight away. Staging recovered:
`PRAGMA quick_check` is ok, the snapshot answers, and it has logged no errors
since 17:23:05. Live keeps its data on `/` and was not touched. This is also
finding M7.

---

## Blocker

### B1. Any account can fill the host's disk, and the previews cache grows without end
- **What I found.** `POST /api/designs` keeps the whole design JSON, unknown
  fields included, up to the 2 MB body limit (`server/input.js:4`,
  `BODY_LIMIT`, and `designContent` at `server/input.js:94`). An account has no
  limit on how many designs it keeps: `pruneDesigns`
  (`server/storage.js:327`) removes only replaced versions with the same name.
  Each design is then served publicly by `GET /api/designs/:id`.
- **Evidence.** `scripts/junk.mjs` on my server: a design whose part has a
  1.9 MB `comment` field returned 200, and `GET` served back 1,900,859 bytes.
- **Rate.** The write limit is 60 a minute per account and 120 per address
  (`server/limits.js:15`). That is about 240 MB a minute from one address, or
  about 14 GB an hour. Ten addresses would fill the host's 1.1 TB of free
  space in about 8 hours. That disk also holds /srv, /home and every other
  service on `operator`.
- **I measured this the hard way:** the same test filled the /tmp quota (see
  the incident above).
- **Previews.** `GET /api/designs/:id/preview.png` needs no account, and every
  distinct (id, view, w, h) is rendered once by SwiftShader Chromium and kept
  forever (`server/previews.js:96`, sizes up to 1600x1600 from
  `server/input.js:8`). One render took 0.6 to 1.2 s and gave about 34 KB. A
  single address (120 a minute) keeps both render slots busy for good. That
  means about two Chromium cores in use, a few GB of PNGs a day, and real
  agents getting "Preview queue busy".
- **Fix.** Validate against a schema with no unknown fields and cap a design at
  64 KB. Cap designs per account (for example 200) and bytes per account. Snap
  preview sizes to a few presets. Cap the previews directory and evict the
  least recently used.

## Major

### M1. Forty addresses close sign-up for everyone, every hour
- **What I found.** Sign-up has a global ceiling of 1,000 an hour
  (`server/limits.js:10`).
- **Evidence.** `scripts/signup-cap.mjs`: 40 addresses made 998 accounts in
  72 s. A fresh, honest sign-up then got `429 signup_full` with
  `Retry-After: 943`, and the attack can be repeated every hour.
- **Why it matters.** On launch day a sign-up gives you a free ship, so this
  shuts the very door the X post points people to. Each address group also
  allows 300 accounts an hour, and accounts never expire.
- **Fix.** Put a challenge (Turnstile; Cloudflare is already in front) or a
  provider sign-in in front of the global ceiling. Count IPv6 by /48. Alert on
  `signup_full`.

### M2. 64 addresses take every machine stream at a site, and 512 viewers is the hard ceiling
- **What I found.** In founder mode the stream limits are 8 per address, 512
  per site and 768 in total (`server/world-stream.js:15`).
- **Evidence.** `scripts/stream-hog.mjs`: 64 addresses opened all 512 Jezero
  streams (512 answers of 200), and the next honest viewer got `503`. That
  client parks its machines, so the base looks dead.
- **Not even an attack.** `scripts/viewers.mjs` with 1,000 honest viewers
  arriving over 30 s gave 512 streams and 488 `503`s. Snapshots and tiles were
  fine (12.7 ms of server CPU per arriving viewer at 300 viewers). So a
  launch-day spike also caps "robots seen moving" at 512 watchers per site.
- **Fix.** Fan out one shared stream per region rather than one per viewer:
  publish region frames through Cloudflare, or poll a cacheable
  `changes?since` page every few seconds. Lower the per-address cap to 2, and
  count IPv6 by /56.

### M3. The public entrance does not survive a reboot, and there is a second, unfiltered one
- **What I found.** `adfuturum-tunnel` (Cloudflare) and `adfuturum-ngrok` are
  transient units (`systemctl --user show ... FragmentPath` gives
  `/run/user/1001/systemd/transient/...`). A host reboot ends both, so
  adfuturum.space goes down until someone re-creates them by hand.
- **Also.** ngrok is a second public way into port 4310 that skips Cloudflare
  and any rule added there later. Both tunnel tokens sit inline in the unit
  environment, which goes against the house rule of keeping credentials in
  Prime or T3 secrets.
- **Fix.** Make the tunnel a real unit with an `EnvironmentFile` at mode 0600
  and `WantedBy=default.target` (linger is on). Stop and remove ngrok.

### M4. The launch window closes by itself on 3 December, and nothing follows
- **What I found.** `world.closes_at` was set at the first start:
  `2026-12-03T01:21:13Z` (`GET /api/world` on live; set at
  `server/storage.js:116` from `WINDOW_DAYS`, default 7).
- **What happens then.** Every manifest change answers `409 window_closed`, so
  the factory's LOAD shows "Closed". Starbase's countdown reaches zero and
  nothing lands, because landing is not built. That is about 22:21 BRT on
  2 December, five days from now.
- **Fix.** Make the window a deliberate setting. Push it out, or show "open"
  until the owner names a launch date, and add a test that fails when the
  window has less than N days left.

### M5. Engine steps block the server's thread for hundreds of milliseconds, against a documented 15 ms
- **What I found.** `docs/WORLD.md:490` says no step is longer than a few
  milliseconds and the longest turn is 15 ms. On my founder server,
  `/api/admin/world/status` reported `longest_step_ms` 509.9 in the first run
  and 377.7 within 20 minutes of a restart.
- **Event-loop stalls.** `scripts/lag.mjs`, which fetches `/api/catalog` every
  50 ms for 90 s, saw p99 165 ms, max 1,166 ms, and 5 requests over 250 ms.
- **On live** (`scripts/livelag.mjs`, one `/api/world` every 2 s): p50 12 ms,
  max 202 ms, 6 of 60 over 100 ms.
- **Caveat.** The host's load average was 58 to 93 on 32 cores (other
  reviewers' headless browsers), so part of this is contention. But a 25x gap
  in single steps is not only load. The offline lab run of `check.mjs` also
  reports a longest step of 481.6 ms.
- **Fix.** Log every step over 20 ms with its job kind, find the long one (a
  route search or dig planner that does not yield), and cap it. Expose
  `turn.longest_step_ms` on live through `ADF_ADMIN_KEY`.

### M6. The first two minutes do not match DESIGN 9b
- **What a stranger sees** (`shots/m/01-open.png`, `02-after-spectate.png`,
  `03-opening-later.png`):
  - The link opens on a sign-in form (callsign, password, ENTER / CREATE /
    SPECTATE, "NO RECOVERY"). DESIGN 9b says it should land in spectate with no
    login.
  - After SPECTATE comes a flat orbit diagram with four labels, and it is
    still the same picture 20 s later. Nothing moves the stranger towards
    Earth or Mars.
  - `dist/index.html` has `og:title` and `og:description` but no `og:image`,
    so a link posted on X gets a card with no picture. DESIGN 9b's share links
    with preview images for designs and ships do not exist.
- **What is good once they get there.** Earth, Starbase, Factory and both
  Mars bases look very good: `shots/m/05-starbase.png`, `06-factory.png`,
  `08-jezero.png` (night, lamp-lit) and `09-korolev.png`.
- **Fix.** Land straight in the opening as a spectator, with sign-in on the
  HUD's SIGN IN only. Let the opening fly to Mars by itself after a few
  seconds of no input. Add an `og:image`, and per-design and per-ship
  `og:image` routes built from the existing preview renderer.

### M7. Unreleased work and staging live in RAM, without git, on a quota shared with every agent
- **What I found.** /tmp is tmpfs (`mount`: `tmpfs on /tmp`, 30 GB, 80% used)
  and is not in the host's hourly snapshots, whose sources are `/`, `/boot`
  and `/boot/efi`. /tmp/adf-r2/merge (the only full working tree), staging,
  staging-data3 and all the round-2 evidence would be gone after a reboot.
- **Shared quota.** The admin user's quota on /tmp is shared, so any agent's
  test can make staging's SQLite fail; I did this by accident (see the
  incident at the top).
- **No history.** There is no git anywhere, so no diff or history between
  releases beyond three tarballs in /home/admin/adf-backups.
- **Fix.** `git init` the live tree and the merge tree on `/srv` now, and
  commit each release. Move staging data to `/srv/.../staging-data`.

### M8. No database backups of its own while players own things; ops is blind on live
- **Backups.** The host snapshot copies `data/adf.db` and `-wal` as raw files
  every hour while they are being written, which is usually but not certainly
  consistent. The only consistent copies are the hand-made pre-deploy ones.
  PLAN B1 promised "Backups of the database before every deploy and daily".
- **No owner view.** Live has no `ADF_ADMIN_KEY`, so the owner cannot read the
  sign-up counters, refusals or engine status, and nothing alerts on
  `signup_full`, `streams_full` or `overloaded`.
- **Fix.** Write an hourly `VACUUM INTO /srv/.../backups/adf-<hour>.db`, keep
  48, and let the host snapshot pick them up. Set `ADF_ADMIN_KEY` through an
  `EnvironmentFile`, and add a cron that alerts on those refusals.

### M9. The founder fleet stalls (no worse than stated)
- `tools/machines/check.mjs` on the live tree gives 13 failures, the same
  number PLAN.md states. Details are under "Founder engine check" below.
- My own founder server at steady state: Jezero 27 running, 2
  `waiting:receiver`, 12 idle; Korolev 24 running, 1 waiting, 14 idle
  (`/api/admin/world/status`).
- After `kill -9`, 70 s down and a restart, it came back with 26 running.
  `integrity_check` was ok and there were no foreign-key violations.

## Minor
- **m1. Anyone can read unpublished designs.** Anonymous visitors list and read
  every player's unpublished designs, with callsign, name and full JSON
  (`server/storage.js:204`; `scripts/accounts.mjs` gave
  `anon reads unpublished design 200`). Either say that "publish" means
  "loadable by others", not "visible", or filter unpublished designs to their
  owner.
- **m2. Manifest packing runs on the server's thread.** It takes up to 93 ms a
  call (`scripts/packer.mjs`: 40 shapes at 6 each) and is not charged to the
  read budget. Ten accounts on five addresses could use half the event loop.
  Fix: move `packLoad` to a worker or charge it to a write budget in ms.
- **m3. No account deletion and no way to export your data.**
- **m4. No security headers.** There is no CSP, no `frame-ancestors` or
  X-Frame-Options, and no Referrer-Policy (`curl -sI https://adfuturum.space/`),
  so the sign-in form can be framed. Fix: add a strict CSP and
  `frame-ancestors 'none'`.
- **m5. `?file=` fetches any URL.** `#/mars/<site>?file=` and
  `render.html?file=` load a design from any URL (`client/render.html:19`), so
  a link on adfuturum.space can show someone else's content. Allow only
  `/content/` paths.
- **m6. Presence can be faked.** It accepts any id, 12 a minute per address
  (`server/presence.js`), so the satellite count can be pushed up (the client
  caps what it draws).
- **m7. Docs disagree with the code.**
  - README says "Sign-in is a callsign only" and "No licence has been chosen
    yet". DESIGN and PLAN say AGPL-3.0, and there is no LICENSE file.
  - AGENTS.md still names /tmp/adf-r2/merge as the working tree and round-2
    owners.
  - `client/src/main.js:2` points to a `docs/ARCHITECTURE.md` that does not
    exist.
  - WORLD.md's cost table (see M5).
- **m8. Physics simplifications that are not shown to the player.**
  - Bank and loose soil density are equal (`shared/sim/soil.js:71`, no swell).
  - Top speed and range ignore slope, obstacles and hotel or heater load at
    -80 °C nights (`shared/design.js:712`: crr 0.15, cap 20 m/s). The Pup's
    63 km/h and 400 km follow from that formula, but the formula leaves those
    things out.
  - What does hold up: solar (500 W/m² peak, the real sun path in
    `server/world-power.js`), batteries (NMC 180 Wh/kg), reactors (1.3 to 5.9 t
    for up to 40 kWe), sintering (3.6 MJ/kg) and aluminium (186 MJ/kg).
- **m9. The test range on a phone draws 173 calls and 172k triangles.** The
  base views draw 26 to 36. The JS heap reaches 166 MB after the full journey
  (`evidence/journey-mobile.log`).
- **m10. `tools/` is a sprawl.** It has 158 scripts with v1 and v2 pairs
  (`gen`/`gen-v2`, `layout.py`/`layout2.mjs`, `works`/`works2`,
  `render`/`render2`) and stale chunks of three builds in `dist/assets`.
- **m11. Hand driving and digging on the range are unconfirmed.** In headless
  desktop (`evidence/drive.log`, Badger), W gave 0.7 then 1.6 km/h at
  3.6–6 kW. DIG with W drew 6.5 kW but LOAD stayed 0.0 kg and CHARGE stayed
  356.40 kWh over about 7 s of wall clock. Software-GL frame rates make this
  inconclusive; the rover unit tests for cutting force, charge and dump pass.
  This needs one run on a real phone.

## What held up
- **Tests.** `npm test` gives 173 of 173 (`evidence/npmtest.log`); the rover
  dump and model tests give 4 of 4.
- **Accounts and tokens.**
  - Tokens are hashed with prefixes, scrypt runs in a capped pool, and every
    failure gets the same 401.
  - The read budget limits the server's own time rather than request counts.
  - Agent keys are refused on account routes (`403 agent_key`).
  - MCP shows anonymous callers only the guide and read tools.
  - There is no `innerHTML` anywhere in the client.
  - Tickets keep tokens out of SSE URLs.
  - The admin routes are off without a key, and the key check takes the same
    time whatever the guess.
- **Abuse defences.** Honest snapshot and tile reads kept answering 200 while
  8 hostile addresses hammered the tiles (`scripts/budget-dos*.mjs`).
- **Data safety.** The migration rehearsal on a copy of the pre-bases backup
  kept players 4, keys 3 and ships 3, seeded 1,449 things, and
  `integrity_check` was ok. The engine came back after `kill -9` (70 s down).
  Old events are pruned. The live database grows about 75 MB a day.
- **The client.** The phone journey (spectate, Earth, Starbase, factory, Mars
  globe, Jezero, Korolev, test range, back) ran with no page errors and no
  failed requests apart from streams closed on purpose
  (`evidence/journey-mobile.log`). It loads 103 requests; Cloudflare sends
  Brotli and caches the assets.
- **The pictures.** Starbase, the factory and both bases at night and by day
  are the best thing in the product.
- **Physical honesty.** Every number on the factory HUD comes from
  `computeDesign`, and none of it is typed in.

## Founder engine check
I ran `node tools/machines/check.mjs --hours 24.66` on my copy. It exits 1
with exactly the 13 failures already known, so this is no worse than stated.
The full report is `evidence/check/check.md`, and the log is
`evidence/check.log`.

The 13 failures, as listed:
- Jezero: excavator-2 idle 1,192 min, grader-4 idle 554 min, excavator-5 and
  grader-5 idle 90 to 120 min.
- Korolev: excavator-1 and excavator-3 idle about 1,200 min.
- Korolev: excavator-4, grader-1 and grader-2 stopped `no_soil` within 4 h.
- Korolev: grader-5 and hauler-1 stopped `no_path`.

Read plainly: about a third of the diggers and graders do nothing for most of
the sol. That goes against the owner's rule that robots are seen moving
whenever something controls them.

The same run reports the engine's cost for one sol:
- 264 s of scheduler CPU (0.3% of a core).
- 42,505 turns, the longest 485.9 ms, and the **longest step 481.6 ms**. This
  confirms M5 outside the live server.
- 90,472 events (99 MB encoded) and 18.1 MB of database growth a sol.

## Not checked
- A real phone or the X in-app browser (headless SwiftShader only).
- The descent by tapping (I moved between scenes through routes).
- OAuth providers (they are off).
- Load through Cloudflare itself, and whether Cloudflare holds SSE
  connections open the way my direct tests did.
- A clean engine timing on a quiet host.
- Digging by hand (m11).
- Whether cloudflared puts the real client address last in `X-Forwarded-For`.
  If it does not, every visitor counts as one address and all the per-address
  limits hit everyone together. Live has no counters route to show it; check
  with `ADF_ADMIN_KEY` on.

## Next five, in order
1. **Close B1 today.** A strict design schema with a 64 KB cap, a cap on
   designs per account, preset preview sizes, and a capped previews directory.
2. **Move the deadline and make the site survive a reboot.** Push the launch
   window out (M4). Make the tunnel a real unit and kill ngrok (M3).
   `git init` and move staging off tmpfs (M7). Hourly `VACUUM INTO` backups
   and `ADF_ADMIN_KEY` with alerts (M8).
3. **Put Turnstile in front of sign-up and in front of opening a stream**
   (M1, M2), and replace per-viewer SSE with a shared, cacheable change feed
   so watching the machines scales past 512.
4. **Find and cap the engine's long steps** (M5), then run the fleet round
   (stalls, charging, pavers) against `check.mjs` with an independent
   re-check.
5. **Rework the first two minutes for the X post** (M6). Land in spectate,
   have the opening fly to Mars by itself, and add `og:image` cards. Then do
   one measured session on a real mid-range phone.
