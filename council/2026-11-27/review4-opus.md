# Ad Futurum release candidate, council round 4 (opus seat), 2026-11-28

Candidate: `/srv/workspaces/personal/scratch/adf-work` (the server files last changed 02:17 UTC; `read-budget.js`
is the newest). I ran my own copy (`rsync --exclude=/data --exclude=/dist`, plus the `dist/` staging built at
02:54 from identical `client/ server/ shared/ content/`) on 4420. That was one server at a time, on fresh data,
on a quiet host: the load average was 2 to 9 during every measurement. Staging and live got nothing from me.
Everything ran under `council4/opus/`. The server is stopped. Data, database copies and tree copies are deleted.
Scripts: `scripts/`. Output: `logs/`. Pictures: `shots/`.

- **Score A, "safe and correct to deploy over live": 9.5/10.** Deploy as it is.
- **Score B, "fit to be live and public after this release": 8/10** (round 3: 7).

Blockers: none. Majors: none.

## Why the server author's last evidence is not enough on its own
`fix3/ev/round3-old-vs-new.txt` (02:09) was written before the last edit of `server/read-budget.js` (02:17).
The author's runs after that edit (`fix3/ev/r3/new-floor-crowd-*.txt`, 02:37 to 02:40, host load about 48)
show honest Factory visits partly refused during a flood: 12 of 32 visits had a 503 with 100 addresses
flooding, and 20 of 28 with 300. I re-measured the final file on a quiet host (`logs/floor-crowd-*.log`):

| Addresses flooding | Thread ms charged a second | `/api/world` p50 / p90 | Honest visits |
| --- | --- | --- | --- |
| 100 | 310 (round 3: 881) | 1 / 4 ms (round 3: 133 / 200) | **41 of 41 served** |
| 300 | 300 (round 3: 935) | 1 / 31 ms (round 3: 664 / 755) | **39 of 40 served**, 1 with one 503 |

So the 503s in the author's run came from host load (see n1), not from the code.

## Round 3 findings

| Finding (seat) | Now | Evidence |
| --- | --- | --- |
| Opus M1: read floors have no total | **Closed** | table above |
| Opus M2 / Sol M2 / Fable minor 1: render lines, a "pending" answer with no job | **Closed**. Turns go by address group, then by account. When every line is taken, the biggest group's idle line is given up. `not_queued` is told over HTTP and MCP, and asking again queues the picture | code read; author's `render-groups` (1,100 accounts at 20 addresses: honest pictures in 1.6 s) and `preview-boundary` |
| Opus M3 / Fable minor 7: the store ceiling is a site-wide off switch | **Partly closed**. A quarter is kept for accounts older than a week. After a flood, newcomers still get `storage_full` until the owner acts (n3) | code read; author's `store-fill` |
| Sol M3: an identical save is refused at the ceiling | **Closed**. At the ceiling, an identical re-save, a same-size replacement and a delete all pass; a larger replacement and a new design get 507 | `logs/store-edges.log` |
| Fable M1, storage: save and delete spend the group's day | **Closed**. 200 save-and-delete cycles against a 20 kB day were never refused, and a neighbour then saved. Keeping designs spends the day (429 after 16). An identical re-save still passes after that | `logs/store-edges.log` |
| Fable M1, reads: one /64 shuts its /48 | **Closed**. Neighbours got 15 of 15 on all five reads while the flood ran (round 3: 429 on all) | `logs/neighbour-reads.log` |
| Sol M4 / Fable minor 2 / Opus m2: engine read ceilings | **Closed**. Each group keeps a twentieth of each ceiling. In the author's burst run, 60 of 60 honest reads were served (round 3: 66 of 66 refused) | code read; author's `s1b` |
| Sol M4: MCP writes refused when reads are busy | **Closed**. While the agent's own address was read-limited (1,682 reads at 200, 82,481 at 429), 5 of 5 MCP saves came back with both pictures. A `design_list` in the same minute got a proper `read_budget` tool error | `logs/agent30.log` |
| Sol B1: rollback stops the transient tunnels | **Closed in the text**. Nothing in the docs or tools stops them. I confirmed both units are `Transient=yes` | `docs/API.md` rollback; `systemctl show` |
| Sol M1: a private design stays on the stand after a session change | **Closed** | `logs/factory-session.log` (below); author's `stale.log` F and G |
| Fable minor 6: a silent stream is never left | **Closed**. Polling takes over after 40 s; a stream that keeps sending is kept | code; author's `stream-silent.log` |
| Fable minor 5: deploy notes | **Closed**: the second `$B`, "45 or more", the storage and `caller` print, and the visitors'-address check | `docs/API.md` |
| Fable minor 9 / Opus m7: names | **Closed**. `Dev` and `Dev 1` pass. `Support 1`, `Staff 2` and `Operator 7` are reserved | `input.js`; author's `names` |
| Opus m6 / Sol minor / Fable minor 8: MINE showed only 50 | **Closed**: two pages of 100 | `data.js:81`; author's `mine-pages` (130 of 130) |
| `storage_rate` label | **Closed**: "Wait N s", "Wait N min", "Limit today" | `index.js:62`; author's `refusals` |
| Opus m4 / Fable minor 7: IPv6 /48 sharing | **Partly closed**: each /64 has a floor inside its /48 | |
| Opus m1: `rsync --delete` of `dist` breaks open tabs once | Open (n2) | |
| Opus m3: one password queue | Open | |
| Opus m5: a retired design says "Not found" on LOAD | Open (polish) | |
| Opus m8 / Fable minor 10: previews `no-store` | Open (polish) | |
| Opus m10 / Fable minor 4: 16 event streams per group | Open | |
| Fable minor 3: sign-up in a busy hour | Open, as documented | |
| Fable minor 8: a held owner, and "belongs to another player" on delete | Open (polish) | |
| Sol minor: a withdrawal from another client leaves stale Factory state; smoke-tool gaps | Open (polish) | |
| Engine long steps, fleet stalls | Known | |

## Round 2 and 3 results, re-checked on the final files
- **Upgrade, rollback and forward again**, on a copy of the 03:00 UTC hourly backup (`adf-20261128T0300Z.db`).
  I ran `tools/harden/rehearse2.mjs` against my own copy of the live code. Results (`logs/rehearse2.log`):
  - all ten player tables were identical at each switch; integrity was ok and the foreign keys clean;
  - the old agent key's MCP save came back with both pictures;
  - retired designs, the withdrawn design, drafts and moderation all behaved as documented;
  - the five losses a rollback gives up were measured as documented.
- **Agent:** sign-up from a fresh address gave 201, then 30 MCP saves 2 s apart. All 30 came back with both
  pictures, the slowest in 570 ms (`logs/agent30.log`).
- **An honest visitor during a flood:** see the table at the top.
- **The Factory after sign-out and after a normal sign-in**, at 390x844 with touch and at 1280x800, real server
  answers, no delays (`logs/factory-session.log`, `shots/fs-*`). 12 of 12 checks passed on each viewport:
  - a visitor sees Pup;
  - after `session.login`, the stand shows Pup with its stats;
  - the player's own draft opens;
  - after sign-out, Pup is back and the draft is gone from the stand, crumb and actions;
  - a deep link to the draft, opened as a visitor, does not show it;
  - signing in from that link leaves the stand full;
  - no page errors.

  The stand was never empty.
- `npm test`: 204 of 204. `check-v2`: 40,606 checks, 0 failed (`logs/npm-test.log`, `logs/check-v2.log`;
  data and TMPDIR on /srv).

## New findings (all minor)
- **n1. The read floors charge wall time, so a flood on a loaded host refuses parts of honest visits.** This is
  the author's 02:37 run at load 48. Live itself shares this host, where load swung to 99 tonight. The client
  degrades on a refused read:
  - the stand falls back to the Season 0 files;
  - a signed-in player's first MINE shows an empty list, which looks like "you have no designs" (`data.js:84`).

  It needs a flood and host load together. The quiet-host runs are clean.
  - Fix: on a refused MINE with nothing in hand, show "Busy" rather than an empty list.
  - Later: charge CPU time (`process.cpuUsage`) instead of wall time.
- **n2. Deploy step 5 still runs `rsync --delete` on `dist`** (round 3 m1). A tab opened before the deploy
  reloads itself once on its next scene. Harmless. Fix: drop `--delete` for `dist`.
- **n3. Once a flood of new accounts reaches 768 MiB, every newcomer's first save is `storage_full`** until the
  owner raises the ceiling or removes designs. The client says "Storage full", which is true but gives the
  player nothing to do. The only signal is a log line an hour. This needs about 24 address groups for a day.
  Fix: count `storage_full` in an alert the owner sees.
- **n4 (polish). The MCP write path charges only the synchronous part of the request**: `try { return handle() }
  finally { spend }` around an async handler (`api.js:254`). The same pattern was already in `reads.run`. It
  undercounts and refuses nobody.

## What I could not check
- A real phone; Cloudflare's address handling (the new `caller` step 8 check is the right test, and it needs the
  admin key).
- Render eviction with 1,024 real accounts on a real server. I relied on the code and the author's module runs.
- The store at its real 1 GiB, and the reserve on a real server. I read the code and the author's `store-fill`
  run, and ran my own module-level edges.
- The silent-stream, `refusals` and `mine-pages` browser runs are the client author's; I read the code, but did
  not replay them.
