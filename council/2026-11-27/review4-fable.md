# Ad Futurum release candidate, council round 4, the last (fable)

Reviewed 2026-11-28, 02:57 to 03:50 UTC (2026-11-27 23:57 to 00:50 BRT). Candidate:
`/srv/workspaces/personal/scratch/adf-work`; staging on 4311 holds the same source (compared file by
file; I sent it nothing). Baseline: the live folder (read only, never contacted). Everything ran from a
private copy (`tree/`), one server at a time on 4430 (fresh data each time) and 4433 (the deploy walk),
one browser at a time. Nothing went to `/tmp`, to live or to staging. Paths starting `ev/` and `scripts/`
sit beside this file. Host load was 0.3 to 15 throughout, 27 to 32 GB of memory available.

The server author of this last fix round was another task of mine and left no report. I treated its half
as unreviewed code: read all nine changed server files against my round 3 copy, and reran every round 3
script that had shown a fault.

## Scores

- **A, "safe and correct to deploy over live": 9 / 10.** Deploy as it is. No blocker, no major. Every
  round 3 major and blocker (mine, opus's three, sol's five) is closed by a rerun of the script that
  showed it, with one small residue of my own M1 (minor 1 below). The deploy steps, the rollback and the
  forward step ran as written on a copy of the 03:00 UTC backup with no player row changed. `npm test`
  204 of 204, `check-v2` 40,606 checks and 0 failed, build clean.
- **B, "fit to be live and public after this release": 8 / 10** (rounds 1 to 3: 5, 6.5, 7.5). The shared
  pools are now bounded and shared out, and I found no cheap way left for one caller to hurt the rest of
  the site. What keeps it from 9 is outside this release: the tunnel units are transient, no git, the
  first screen is a form, fleet stalls, no real phone, and nobody has yet seen which address Cloudflare
  hands the server (every share rests on it; step 8 now has the check).

## Round 3 findings

| Round 3 finding (who) | Now | Evidence |
| --- | --- | --- |
| One caller spends its group's storage day by saving and deleting (fable M1) | **closed**: 960 save and delete cycles from 16 accounts of one /48 in 83 s, store unchanged, the neighbour's first save 200, its agent's too | `ev/s3-storage.txt` |
| One /64 shuts reads for its /48 (fable M1, opus m4) | **partly**: one /64 looping: neighbours 15 of 15 on every read; 16 /64s: 20 of 20; a /56 (256 /64s): neighbours refused (minor 1) | `ev/s1d-neighbour-reads.txt`, `ev/s1e-neighbour-56.txt` |
| Read floors have no total: 100 addresses take 881 ms a second (opus M1) | **closed**: 309 ms a second charged over 40 s with 100 and with 300 addresses (250 plus the burst); `/api/world` p50 1 ms and 0 ms | `ev/floor-crowd.txt` |
| Render queue: turns by account, 1,024 lines can be held, a refused caller told "pending" (opus M2, sol M2, fable minor 1) | **closed**: `dropped` where there is no job, and the next ask queues it; with 60 accounts of one /48 keeping their lines full, 4 of 4 honest saves came with both pictures in 0.3 s (round 3: none, 4 to 14 s later). Left: 1,024 accounts at 1,024 address groups all asking within 10 s still hold every line (the author's own log; read, not rerun) | `ev/sol-boundaries.txt`, `ev/s4-render-queue-60.txt`, `fix3/ev/round3-old-vs-new.txt` |
| The store ceiling is an off switch for everyone (opus M3, fable minor 7) | **partly, as far as this release goes**: accounts under a week stop at three quarters (2.24 of 3 MiB in my run); a delete and a same-size save pass at the ceiling. Still the owner's to raise, and still no tool to remove an account's designs | `ev/s3-storage.txt`, `ev/sol-boundaries.txt`, `server/storage.js:317` |
| At the exact ceiling an identical save is refused (sol M3) | **closed**: sol's script: "identical save accepted", "same-size replacement accepted" | `ev/sol-boundaries.txt` |
| Rollback steps stop the transient tunnel units and cannot start them again (sol B1) | **closed in the notes**: no step stops them, and the notes say why. Both units are still transient (read with `systemctl show`); I did not touch them. The price is minor 2 | `docs/API.md:1211-1240` |
| Factory keeps a drawn private design while the new session loads (sol M1) | **closed**: 150 ms after sign-out the draft has left the stand, the crumb and the address, with the lists held or refused as well; authors' check 44 of 44 on my server | `ev/client/stale.log`, `ev/client/r4-factory.log` |
| A healthy budget gets no admission at a full ceiling; MCP writes gated by the read budget (sol M4, fable minor 2, opus m2) | **closed**: with 4 and 8 /48s at the ground and scan ceilings an honest visitor got 15 of 15 of both (round 3: 0 of 66); with its address's read budget spent, an agent's `design_list` is a `read_budget` tool error while `design_save` (2 pictures), `design_delete` and `manifest_add` succeed | `ev/s1-fair-reads.txt`, `ev/r4-misc.txt` |
| Deploy notes, four details (fable minor 5, opus m1) | **closed**: new backup folder for the second deploy, "45 or more", the stats read whole, `caller` in the stats (`127.0.0.1` from the host, the /48 for an IPv6 caller). `rsync --delete` on `dist` stays (an old tab reloads itself once: checked in round 3) | `ev/deploy-2-walk.txt`, `ev/r4-misc.txt` |
| A stream that opens and says nothing (fable minor 6) | **closed**: left after 40.0 and 41.3 s, polling takes over, the real stream stays live; 22 of 22 | `ev/client/stream-silent.log` |
| MINE lists 50 of 200 (fable minor 8, opus m6, sol minor) | **closed**: two pages of 100; 4 of 4 | `ev/client/mine-pages.log` |
| `storage_rate` says only WAIT (fable M1) | **closed**: "Wait 30 s", "Wait 10 min", "Limit today"; 34 of 34 | `ev/client/refusals.log` |
| Reserved names: Dev, Support 1 (fable minor 9, opus m7) | **closed**: Dev, Dev Patel, Dev 1 pass; Support 1, Staff 2, Operator 7 reserved; Apollo 11, Staff Sgt pass. Any name with NASA in it is still reserved | `ev/names.txt` |
| Sign-up on a busy hour; password queue one pool (fable minor 3, opus m3) | **open, as documented**; unchanged code. Three fresh addresses and eight at once behind one carrier address all got in | `ev/r4-misc.txt` |
| Account event streams, 16 a group (fable minor 4, opus m10) | **open**, unchanged | |
| A held owner who unpublishes cannot publish again and is not told of the hold; "belongs to another player" on deleting a replaced design (fable minor 8) | **open**, polish; seen again in the walk | `ev/deploy-4-after-upgrade.txt` |
| Retired design says "Not found" on LOAD (opus m5); publish and delete from another client leave the Factory stale (sol minor); smoke tool exits 0 on errors and skips Starbase (sol minor) | **open**, polish; files unchanged | |
| Previews `no-store`; 404 in the console for withdrawn cargo; 48 KB of stats on a 133-byte design (carried) | **open**, polish | |

## Did the last round break anything

- **An agent's saves keep their pictures.** 120 saves back to back, 2 pictures each; the 61st in a minute
  is a tool error with `retry_after_s`; batch of 9 refused; quota, delete, unpublish as before
  (`ev/s6-mcp-agent.txt`, the same lines as round 3).
- **An honest visitor during a flood.** With 6 and 30 addresses flooding: every read of nine kinds, 12 of
  12, and a visitor that stays 40 of 40 (`ev/s1-fair-reads.txt`). With 100 addresses: a fresh visitor a
  second and one that stays, all six kinds answered, slowest 294 ms. With 300: lists, designs and machine
  pages all answered; a fresh visitor's ground, things and placements reads were `503 overloaded` 8 or 9
  times of 28, and the visitor that stays got 14 of 14 (`ev/floor-crowd.txt`). That is the documented
  price of the total holding (0.67 ms a second each at 300), and the round 3 code served them only at
  664 ms a request (opus, round 3). Not a regression I would hold the release for.
- **Sign-up from a fresh address.** 201 from IPv4, IPv6 and a carrier address; `Founder` and `Support 1`
  reserved (`ev/r4-misc.txt`).
- **Upgrade, rollback, forward** on a copy of `adf-20261128T0300Z.db` (the newest), seeded under the live
  code with six accounts, drafts, published designs, a deleted design another ship carries, bay and
  pallet cargo. Steps as written, my PID for systemctl and port 4433. After the first start: 13 tables row
  for row the same as the backup, integrity ok, foreign keys clean; every step 8 line as the notes print
  it; old sessions, the old key and four old passwords work; smoke journey `no errors`. Rollback: the old
  code starts and serves on the same file (by hash only `things`, the engine's own, differs), drafts are
  public again as the notes say. Forward with a new folder: same tables, hide, hold and suspension back
  in force (`ev/deploy-1-seed.txt` to `ev/deploy-6-forward.txt`, `ev/deploy-hash-*.json`).
  The FAIL lines there are mine, not the release's: two in `deploy-4` because my script skipped the step
  that puts a retired founder design on a ship by hand (done before the rollback: the same checks pass in
  `deploy-6`), and three in `deploy-6` expecting a suspended account to sign in and a manifest I had
  changed myself to be unchanged, as in round 3.
- **The Factory for an honest player** (`ev/client/r4-factory.log`, `r4-factory-H1-rerun.log`, 390x844
  touch and 1280x800). A visitor looking at a founder design signs in: the design stays, MINE lists both
  designs. An owner with a draft on the stand signs out: a public design is on the stand 160 ms later;
  signs in again: stand not empty, the draft opens and can be published. A link to a draft opened signed
  out shows the first founder design, and stays there after sign-in. With the lists answering 503 for
  12 s at sign-out the draft is gone and a bundled design is on the stand. Never an empty stand, no page
  error. My round 3 button journey: 56 of 56 (`ev/client/c1-factory.log`).

## New findings

No blocker, no major.

1. **Minor. A subscriber with a /56 still shuts reads for its /48.** The /64 floors inside a /48 are
   shared equally among the /64s that ask (`server/read-budget.js:151-153`), and a home line often has
   256 of them. With 256 /64s each validating (`scripts/s1e-neighbour-56.mjs`, `ev/s1e-neighbour-56.txt`):
   a neighbour staying on its /64 got 9 of 20 design lists and 0 of 60 machine, ground and placement
   reads (`429 read_budget`); visitors from other networks 80 of 80. On live the same loop touches only
   the attacker's own /64s. Needs intent, stays inside one /48, no data at risk. Fix: key the floor's
   member on the /56 instead of the /64, so a /56 is one turn.
2. **Minor. A rollback is now public.** Round 3's procedure closed the entrance before the old code
   ran; now the tunnels stay up, so for as long as a rollback lasts every draft is in the open list on
   the public site. The notes say so plainly and tell the owner to roll forward instead; it is still a
   promise to players given up in public. Fix: before the deploy, save both unit definitions
   (`systemctl --user cat adfuturum-tunnel > $B/adfuturum-tunnel.service.before`, mode 600, it may hold
   the token) so the entrance can be closed and reopened, or make the two units permanent first.
3. **Polish.** (a) After the lists were refused at sign-out the Factory keeps the bundled list (Mole 1,
   alphabetical) and does not read the real one again by itself 18 s after the server answers. (b) A link
   to one's own draft opened before signing in is replaced by a founder design and not reopened after
   sign-in. (c) Live's unit has no `TMPDIR`, so the picture renderer's browser profile goes to `/tmp`,
   which other projects filled three times on the 27th; saves do not depend on it, pictures do (the
   store's own temp tables never touch disk: checked on a running server after 1,000 saves).

## What I could not check

- A real phone, WebKit, Firefox; the address Cloudflare or ngrok hands the server; systemd and the
  tunnel units themselves (read only).
- Not rerun by me, taken from the author's log after reading the code: opus's 150-account render crowd,
  the 1,024-line cases, the 40 MiB store fill with a week-old account, the ten-minute IPv4 save and
  delete, the full sign-up flood (that code is unchanged).
- The 1 GiB ceiling at its real size (3 MiB here); memory over days (my server stood at 620 MB resident
  after an hour of floods and a render crowd; live is at 276 MB after 12 hours).
- Provider sign-in; the upgrade under load; the three real players' legacy keys (rows unchanged).

## Left behind

Nothing on live or staging. My servers are stopped and their data deleted, with the copy of the live
code and of the backup. `tree/` (source only, `node_modules` linked), `scripts/` and `ev/` stay. One slip,
the same as in round 3: a wait loop matched its own command line and ran 8 minutes; I stopped it by its
task, and nothing else was running under it.
