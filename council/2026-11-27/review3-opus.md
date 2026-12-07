# Ad Futurum release candidate, council round 3 (opus seat), 2026-11-27

Candidate: `/srv/workspaces/personal/scratch/adf-work`. Staging (:4311) is the same apart from PLAN.md; I sent it nothing.
Baseline: the live folder (read only, never contacted). All work ran on my own servers built from private
copies: 4420 (candidate, fresh data, founder mode, admin key), 4421 (the deploy walk: live code then the
candidate, on a copy of `adf-20261127T2200Z.db`), 4422 (store ceiling at 40 MiB) and 4423 (live code, fresh
data, for comparisons). Nothing was written to /tmp. Scripts are in `scripts/`, output in `logs/`, pictures in
`shots/`. The servers are stopped, and the data, the database copies and the backup copies are deleted.

- **Score A, "safe and correct to deploy over live": 9/10.** The upgrade, the deploy steps as written, the
  rollback and the roll-forward all ran clean on a copy of the newest backup with seeded player state. Every
  round 2 finding that harmed honest users without an attacker is closed, and the client passes everything
  I played. What remains needs dozens to hundreds of addresses. Only M1 is cheaper on this release than on
  live, and it slows the site without refusing anyone or risking data.
- **Score B, "fit to be live and public after this release": 7/10** (round 1: 5; round 2: 6). Three shared
  pools can still be gamed by many accounts or addresses (M1 to M3). Sign-up still closes for the hour from
  about 95 addresses, there is no admin key on live, and the known outside-scope items remain: a transient
  tunnel, ngrok, and fleet stalls.

`npm test` 197/197, `check-v2` 40,606 checks with 0 failed (`logs/npm-test.log`, `logs/check-v2.log`; data on /srv).

## Blocker

None.

## Major

### M1. The read-budget floors have no total, so 100 addresses take most of the server thread (cheaper than on live)
- **What.** Each address group keeps a floor of 10 ms a second "whatever the others do"
  (`server/read-budget.js:96`). Nothing bounds the floors together. Validation has also lost its count a
  minute: live charges it to `write`, 120 a minute per address. Now only the budget counts it
  (`server/api.js:156`).
- **Evidence** (`scripts/floor-crowd.mjs`, `logs/floor-crowd.log`). Each group validates a 150-part design
  as fast as it is answered. `/api/world` is not metered, so its latency is the event loop's.

  | Groups (IPv4) | Candidate: read ms charged a second | Candidate: `/api/world` p50 / p90 | Live code: p50 / p90 |
  | --- | --- | --- | --- |
  | 16 | 295 | 1 / 19 ms | |
  | 100 | **881** (documented total for all readers: 250) | **133 / 200 ms** | 2 / 81 ms |
  | 300 | 935 (thread saturated) | **664 / 755 ms** | 345 / 492 ms |

  Honest Factory visits were still answered in every run (40/40 and 30/30), only slowly. Nobody is refused,
  so nothing tells the owner.
- **Fix.** Draw floor reads from one shared pool (for example 250 ms a second, taken in turn), or give
  `/api/designs/validate` a count a minute again.

### M2. The fair render queue has a 1,024-account ceiling that one actor can hold, and it slows linearly before that
- **What.** Every account gets its own line, and a new account is refused a line once 1,024 exist
  (`server/previews.js:209`). A refused caller is told "pending" and never queued. Turns go per account,
  not per address group.
- **Evidence.**
  - Module run (`scripts/render-lines.mjs`, `logs/render-lines.log`): with 1,024 lines held and refilled
    at 18 asks a second, an honest account asking as told for 90 s was never queued (12 refusals), while
    2,384 other pictures were drawn.
  - Real server, with Chromium (`scripts/render-crowd.mjs`, `logs/render-crowd-*.log`): with no attacker,
    the honest agent's saves come back with both pictures in about 0.3 s. Then 150 accounts were made in
    2.6 s from 30 IPv4 addresses, each asking for founder pictures every 1.5 s. The honest agent's saves
    then came back with no picture (0 of 5), and each pair arrived 17 to 24 s later through
    `design_preview`. Anonymous visitors still got theirs in about 7 s.
- **Compared with live.** Not a regression: live has a FIFO queue that anyone can fill. Holding 1,024 lines
  takes about 1,024 accounts: roughly 4 hours from one /48, or 1 to 2 hours from about 20 IPv4 addresses.
  After that it costs about 13 GETs a second. Sessions last 30 days.
- **Fix.** Share turns by address group first (the `wideGroup`, as visitors already are), then by account
  inside a group. When the line table is full, drop the longest-idle line instead of refusing the newcomer.

### M3. The 1 GiB design store becomes a site-wide off switch for saves
- **What.** The store ceiling is shared by every account. One group may add 32 MiB a day, so 32 address
  groups fill it (`server/capacity.js:25`). After that, every new design from every player answers 507
  `storage_full` (`requireRoom`) until the owner raises `ADF_DESIGN_STORE_MB` and restarts.
- **Evidence** (`scripts/store-fill.mjs`, `logs/store-fill.log`). With the ceiling at 40 MiB, 8 IPv4
  addresses (89 young accounts) filled it in 59 s. A newcomer's first small save just fit; the next four
  honest saves were all `507 storage_full`. The factory shows "Storage full", which is right but leaves
  the player nothing to do.
- **Cost at the real size.** About 256 accounts made a day ahead (4 MiB each after their first day), then
  32 addresses for about 9 minutes (2 saves a second per address). Live has no admin key, so the only
  signal is a log line at 80%.
- **Compared with live.** Not a regression for the host: live lets the same attacker fill the host disk.
- **Fix.** Give young accounts (under a week, or with nothing published) their own share of the ceiling,
  so a flood of new accounts cannot reach established players' room. Alert on `storage_full`.

## Minor
- **m1. Deploy notes.**
  - Step 5's `rsync --delete` of `dist` removes the old hashed chunks that `vite.config.js`
    (`emptyOutDir: false`) keeps so open tabs still work. A tab opened before the deploy got
    `404 /assets/factory-qRsUJayj.js` on its next scene and reloaded itself once (`logs/open-tab.log`).
    That is harmless, but contrary to the config's intent. Fix: drop `--delete` for `dist` only.
  - Step 8 says the published list "prints `45`". That holds only while no player has published; with two
    player designs it printed 47. Fix: count the FOUNDER-owned designs.
- **m2. Per-kind engine ceilings can still be taken by four groups.** Ground tiles are 100 a second for the
  site and 25 a group, at 300 a minute per IPv4 address or /64. So 20 IPv4 addresses or 4 /48s take every
  tile page, and refused pages leave dug ground stale (read, not run). Live needed about 50 IPv4 addresses
  and one /48. Fix: count tiles by group within a share of the ceiling, and serve cached pages past it.
- **m3. The password queue is one pool.** During my 95-address sign-up flood, 1,125 attempts got
  `503 busy`, and so would sign-ins. A carrier address got 2 `busy` out of 22. Same on live. Fix: put
  sign-in ahead of sign-up in the queue.
- **m4. IPv6 phones sharing a carrier /48** now share one read budget (50 ms a second; live gave each /64
  its own), 6 streams, and the sign-up and storage shares. Fine at today's scale; watch `refused`.
- **m5. A retired founder design reads fine by id but answers "Design not found" on LOAD**
  (`logs/retired.log`), so the factory says "Not found" for a design on screen. Fix: a `retired` code and a
  label for it.
- **m6. MINE shows the newest 50 designs.** An account past 50 (up to 200 after its first day) can delete
  only those 50 from the browser. The API pages with `offset`; the UI does not.
- **m7. Callsigns.** "Dev", "Real Dev", "Team Dev", "Owner" and "Root" are reserved; Dev is a common
  given name. Polish.
- **m8. Picture responses for public designs are `private, no-store`** (round 2 m8), so they can't be cached.
- **m9. Engine long steps are logged, not fixed** (known). 20 to 63 ms `finish` and `forecast` steps here.
- **m10. Account event streams.** 1,024 for the site and 16 a group, so 64 groups hold them all; the
  client retries. Read, not run.

## Round 2 findings

| Round 2 finding (seat) | Now | Evidence |
| --- | --- | --- |
| Opus N1: one /48 closes sign-up in 1.4 s; failed attempts use places | **Closed** for the /48 and for refunds; **partly** overall: 95 IPv4 addresses closed the hour in 49 s, as documented | `logs/signup-close.log`; fix2 `opus-signup-flood.txt` |
| Opus N2: an agent saving often loses pictures and gets HTTP 429 | **Closed** without an attacker (3 of 3 saves with both pictures, about 0.3 s); limits arrive as tool errors; under 150 accounts, see M2 | `logs/render-crowd-0.log`, `logs/mcp-batch.log` |
| Opus N3: no site ceiling or free-disk floor | **Closed** as asked (ceiling, floor, group day, log line); the ceiling is now a target (M3) | `logs/store-fill.log` |
| Opus m1 / Fable M2: callsign filter | **Closed** (Leon, Elton, Space Cadet pass; Moderator, NASA reserved) | `logs/names.log`, client `Reserved` |
| Opus m2 / Fable minor 4: a hidden design returns after a resave | **Closed**: the hold is on the account; it covers the MCP path; unhide lifts it | `logs/moderation.log` |
| Opus m3 / Fable minor 1 / Sol M5: deploy notes lack commands | **Closed**: walked as written, every check as stated (m1 nits) | `logs/deploy-walk.log` |
| Opus m4: no UNPUBLISH | **Closed**: UNPUBLISH and DELETE (with Confirm) on both viewports | `logs/client-*.log` |
| Opus m5: carrier NAT | **Closed** for IPv4; IPv6 /48 sharing is m4 | |
| Opus m6 / Sol M6: engine stalls | Open (known) | |
| Opus m7: `?file=` fetches any URL | **Closed**: same-origin `/content/` only, and `..` is refused after decoding | `render.js:44` |
| Opus m8: previews no-store | Open (m8) | |
| Fable M1: server-wide read ceilings, one account shuts design reads | **Closed**: database reads have no ceiling, a ceiling is counted after the caller's own budget, batches are at most 8 and counted per message; honest visits served under 16, 100 and 300 groups. M1 is the new residue | `logs/floor-crowd.log` |
| Fable M3: rules not told; no way out at quota | **Closed**: field named over MCP and in the UI ("Part 1 id", "Bad name", "Design limit"); `design_delete` and `design_unpublish`; rules in the guide | `logs/after-upgrade.log`, `logs/client-*.log` |
| Fable M4: one /48 closes sign-up and fills streams | **Closed** for one /48 (one group); see the N1 row for many addresses | |
| Fable minor 2 / Sol B1: rollback silently drops privacy and moderation | **Closed** as procedure: losses stated, public entrance closed first; walked clean, then forward again | `logs/rollback-walk.log` |
| Fable minor 3: MCP batches ×100 | **Closed** (9 messages: 400 `batch_too_large`) | `logs/mcp-batch.log` |
| Fable minor 5: deleted-before-upgrade designs readable by id | **Closed** (a design Leon deleted on live is 404 for others and stays on Cadet's ship) | `logs/after-upgrade.log` |
| Fable minor 6: account event streams | Partly (m10) | |
| Fable minor 7: IPv6 /56 lumps phones | Changed to /48: partly (m4) | |
| Sol M1: retired designs loadable as new cargo | **Closed** (4 of 4 refused; m5 is wording) | `logs/retired.log` |
| Sol M2: Factory address quota refuses carrier traffic | **Closed**: database reads are not counted a minute | fix2 `fair-reads.txt`, consistent with mine |
| Sol M3: late draft after a session change | **Closed**: sign-out and account switch, both viewports, real server | `logs/client-*.log` |
| Sol M4: no site ceiling | **Closed**, then see M3 | |
| Sol minor: quota error says "Taken" | **Closed** ("Design limit") | |

## What held up
- **The upgrade, on the newest hourly copy.** Under the live code I seeded:
  - accounts named Space Cadet, Leon, Moderator and Dev;
  - an agent key, a draft, and a published design with unknown fields;
  - an emoji-named design, and a design deleted, and another withdrawn, while another ship carried them;
  - 231 designs on one account, and cargo of five designs.

  Then I followed the release steps as written. The only substitutions were my own PID for systemctl,
  port 4421, and copies of the unit file and env file. Results (`logs/deploy-walk.log`):
  - all 13 player and world tables were identical before and after the first start; integrity ok,
    foreign keys 0;
  - every step 8 check matched (404, 200, 204, `name_reserved`, 404 on admin with no key), and the smoke
    journey reported no errors;
  - old session and agent key work; MCP save from the old key came back with both pictures;
  - reserved names still sign in; drafts private; old content loads and publishes;
  - the 231-design account can replace but not add.
- **Rollback and forward again** (`logs/rollback-walk.log`): the old code started on the upgraded file and
  served; all tables were identical; the smoke journey had no errors; forward again was identical.
- **Moderation against existing cargo** (`logs/moderation.log`):
  - the buyer of a hidden design keeps it and can still add and remove copies;
  - the held author gets `publish_held` over HTTP and MCP, can still unpublish, and is released on unhide;
  - a copier who published identical content is held too, as documented.
- **Client, real server answers, 390x844 touch and 1280x800** (`logs/client-phone.log`,
  `logs/client-desktop.log`, `shots/client/`): 12 of 12 checks passed on each viewport, with no console
  errors:
  - sign-up refusals ("Reserved"), paste refusals naming the field, the full PUBLISH, UNPUBLISH and DELETE
    cycle, and "Design limit" at quota;
  - a draft answer held 6 s and arriving after sign-out, or after a switch to another account, is not drawn.

  (The first desktop run's DELETE failure was my script: its screenshot outlasted the 3.5 s confirm
  window. The rerun passed.)
- **Mars with the stream refused (503).** Both bases draw. Snapshot polls ran every 5 to 6 s, all 200, with
  19 and 14 machines known, and the stream was retried once (`logs/mars-stream-refused.log`). Few machines
  moved, which is the known fleet stall.
- **Touch.** One-finger drag and pinch move the camera at Starbase, Jezero and the Mars globe. The page
  stayed at scale 1 and scroll 0 (`logs/mars-touch-run1.log`).
- **MCP.** A batch of 9 gets 400 `batch_too_large`; going past the minute's count is a tool error with
  `retry_after_s`, not HTTP 429.

## What I could not check
- A real phone, iOS Safari, in-app browsers: emulation only.
- Which address Cloudflare hands the live process. Every per-group limit depends on it.
- The render line ceiling on a real server with 1,024 real accounts (module run, plus 150 on a server); the
  store at its real 1 GiB (scaled to 40 MiB); tile ceilings (read only).
- Engine timing on a quiet host (load 12 to 20 throughout); provider sign-in; the real players' legacy keys.

## Notes on my own run
My first deploy walk is void (`logs/deploy-walk-INVALID-old-server-kept-running.log`). My stop command
killed a wrapper shell instead of my server, so the old server kept serving during the walk. I reset the
copy and walked again with corrected process handling. That error was confined to my own copy and my own
port.
