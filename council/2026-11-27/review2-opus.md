# Ad Futurum release candidate: council review round 2 (opus seat), 2026-11-27

Candidate: /srv/workspaces/personal/scratch/adf-work (staging :4311 runs the same code; `diff -rq`
shows only PLAN.md differs). Baseline: the live tree. Read-only on both. All hostile and heavy
tests ran on my own servers from a private copy (`tree/`, `live-tree/`): 4420 (candidate, `--dev`,
founder, `ADF_TRUST_PROXY=loopback`, `ADF_ADMIN_KEY` set) and 4421 (production builds, on a copy of
`adf-backups/hourly/adf-20261127T2100Z.db`). Nothing was written to /tmp. On staging I sent only GETs.
Live: not touched. Scripts in `scripts/`, logs in `logs/`, screenshots in `shots/`. My servers are stopped, and the tree copies and test data are deleted.

- **Score A (safe and correct to deploy over live): 7/10.**
- **Score B (site after this release fit to be live and public): 6/10** (round 1: 5).

`npm test` 182/182 in my copy (`logs/npmtest.log`). The data upgrade, rollback and roll-forward are
clean. Drafts are private on every path I tried. Each fix I played in the browser works. Three new
or residual problems keep A below 9. Two of them are limits that the new code made worse.

---

## Blocker

None.

## Major

### N1. Sign-up for everyone closes in 1.4 s from one IPv6 /48, and failed attempts use up the places
- **What I found.** `rate.signupPassword` (`server/limits.js`) counts the attempt against the hourly
  pools *before* it hashes the password. If scrypt then says `503 busy` (queue at 64,
  `server/auth.js:67`), the place is still used. The same is true when the callsign turns out
  to be taken.
- **Evidence.** `scripts/signup-flood.mjs`, `logs/signup-flood.log`. I used 160 /56 groups inside one
  /48 and sent 12 attempts per group at once. In 1.4 s that gave 121 accounts, 842 `503 busy` and
  139 `429 signup_full`. Three honest sign-ups after it (one IPv4, one IPv6, another IPv4) all got
  `429 signup_full` until the next clock hour.
- **Compared with round 1.** Round 1 needed 40 IPv4 addresses and 72 s, and left 998 accounts behind.
  Now it takes 120 IPv4 addresses, or one /48, which is free from a tunnel broker and standard on many
  VPSs. It takes about a second, can be repeated every hour, and leaves almost nothing in `players`
  (only the `refused.signup_full` counter, and live has no admin key to read it).
- **Fix.** Charge the pools only after the account row is written, or refund on `busy` and
  `name_taken`. Key the newcomer reserve on /48 for IPv6. Put Turnstile in front of the global pools.

### N2. An agent that saves often loses its pictures, and then loses MCP altogether for seconds
- **What I found.** Every cold preview charges a fixed 100 ms to the caller's read budget
  (`api.js`, `preview()`: `reads.run(req, () => {}, undefined, 100)`). An address group has 500 ms in
  hand and 50 ms a second of refill (`read-budget.js`). The whole `/mcp` request also runs inside that
  budget. Each `design_save` renders two cold views, and cold renders are also capped at 6 a minute
  per account and **24 a minute for the whole site** (`limits.js`, `previewCold`).
- **Evidence.** `scripts/agent-previews.mjs`, `agent-pace.mjs`, `logs/agent-*.log`:
  - Saves back to back: saves 1 and 2 come back with images, save 3 says "preview unavailable", and
    saves 4 to 6 get **HTTP 429 `{"error":"read_budget"}`** for the whole MCP call. That is a transport
    error, not a tool error.
  - One save plus one `design_preview` every 10 s: 4 of 10 iterations have no pictures
    (`preview_rate_limit`).
  - Every 30 s: 10 of 10 are fine.
  - Four accounts on four addresses can use up the 24-a-minute global allowance, so no agent on the
    site gets pictures during that minute (`drainers cold renders [3,3,2,3]`).
- **Why it matters.** The agent path is the headline of the product, and a model iterating on a design
  works at about the 10 s pace. A player's agent and browser behind one address share the same 500 ms,
  so the agent's renders also slow the player's own Mars view.
- **Fix.**
  - Do not charge Chromium time to the Node read budget: it is off-thread and already capped.
  - Render one view on save, not two.
  - Raise per-account cold renders to about 20 a minute and the global allowance to what two Chromium
    slots really do (about 120 a minute).
  - Turn budget refusals inside MCP into tool errors, not HTTP 429.

### N3. Disk fill (round 1 B1) is now slow but still unbounded across accounts
- **What holds.** I confirmed the strict schema with unknown fields refused at any depth, the
  32 KiB design cap and the 128 KiB body cap (`logs/storage-drafts.log`). The quota stops an account
  at 200 designs (`quota-count`), or at 78 designs of about 31 KiB, which is 4 MiB with stats
  (`logs/quota2.log`). Replacing a name at the cap still works.
- **What is left.** There is no site-wide ceiling, no free-disk floor and no alert. At 1,000 sign-ups
  an hour × 4 MiB, an attacker with one /48 (see N1) can add about 4 GiB an hour, roughly 96 GiB a day.
  The disk is the host's `/`, shared with every service, with 1.1 TB free. That is no longer a
  one-afternoon fill, but nothing would notice it.
- **Fix.** Refuse design writes below a free-disk floor (for example 50 GB). Add a site-wide byte
  ceiling for accounts younger than a day, or a smaller quota (512 KiB) until an account is a day old.
  Alert on `design_quota` and `signup_full`.

## Minor
- **m1. Reserved callsigns block real names.** The fuzzy match refuses Leon, Amin, Admir, Elton, Eon,
  Melon, Space, Spacer, Steff and Admit, among others. The player sees "Taken". Fix: exact
  and look-alike matches only for 4-letter words, with edit distance from 6 letters up.
- **m2. A hidden design comes back if the owner resaves it with any one-byte change** (new id, publish
  200). This matches the documented per-ID semantics, but moderation then needs a suspend.
  Fix: hide by owner+name as well.
- **m3. Release notes are thin for an operator.**
  - The "Release: public access controls" section has no commands. Copy, build and code backup are left
    to be inferred from the earlier section.
  - It says to put `ADF_ADMIN_KEY` "in the existing private environment file", but the live unit has no
    `EnvironmentFile` (`systemctl --user cat adfuturum`).
  - Fix: list the six steps with commands (VACUUM INTO, tar of the code, build, rsync with
    `content --delete`, restart, smoke), create the 0600 env file, and state that a rollback makes
    drafts public again and lifts every hide and suspension.
- **m4. The browser can PUBLISH but not unpublish,** and publishing is one tap with no confirmation.
  Fix: an UNPUBLISH action under "Published".
- **m5. Carrier NAT gets less than before.**
  - Sign-up from one IPv4 address: one at a time, so 7 of 8 simultaneous attempts get "Wait 1 s".
    30 a minute and 60 an hour (was 300).
  - Machine streams: 2 for each address across both sites. The third phone polls instead, and polling
    worked (below), so this is acceptable. Watch `too_many_streams` once there is an admin key.
- **m6. Engine long steps are logged, not fixed (round 1 M5).** My founder server logged about 150 lines
  over 50 minutes. `finish` steps of 20 to 209 ms (host load 25 to 50). The log suppression works.
- **m7. Still open from round 1:** no CSP (headers otherwise added), `render.html?file=` fetches any URL,
  presence can be inflated, there is no account deletion or export, and an account event stream above
  256 site-wide is refused (the factory then misses live agent saves).
- **m8. Preview responses are now `private, no-store` even for public designs,** so Cloudflare cannot
  cache them. This is harmless at today's volume.

## Round 1 blockers and majors

| Round 1 finding (seat) | Status | Evidence |
| --- | --- | --- |
| Disk fill through design saves (all three, B1) | **Partly** | schema, 32 KiB and 4 MiB/200 enforced; no site-wide ceiling (N3) |
| Previews: any size, cached forever, no account (opus B1, fable B2, sol B2) | **Closed** | only 320/640/960 presets on disk; cache cap and startup trim checked on `makePreviewCache`; cold renders capped (but see N2) |
| Read budget gaps: design reads, validate, manifest, catch-up, previews (sol B2) | **Closed** (packing on writes still on the thread) | code read; 429/503 behaviour seen |
| Sign-up closed by 40 addresses (opus M1, fable M1, sol M2) | **Partly / open** | now 120 groups or one /48, in 1.4 s (N1) |
| All machine streams taken by 64 addresses (opus M2, fable M6) | **Partly** | one /48 still takes all 384 slots (`logs/stream-hog.log`); the client now falls back to polling and keeps machines moving (desktop: `polling`, 22 known, pages every 5–10 s) |
| Tunnel and ngrok transient (opus M3, fable M2) | Not in this release | |
| Window closes 3 Dec (opus M4, fable M3, sol M5) | Closed by the owner (10 Dec); nothing follows the close | |
| Engine long steps (opus M5) | **Partly**: logged only (m6) | |
| First two minutes, og:image (opus M6, fable M5, sol M4) | **Partly**: og card and Starbase FACTORY action done; sign-in first screen is the owner's choice | `shots/*/01-open.png`, `04-starbase.png` |
| tmpfs working tree, no git (opus M7) | **Partly**: tree on /srv; git waiting on the owner | |
| No backups, no admin view (opus M8, sol M3) | **Partly**: hourly consistent backups exist; no admin key on live | |
| Fleet stalls (opus M9, fable M7) | Not in this release | |
| No moderation; drafts public (fable M4, sol M1, opus m1) | **Closed** (m1, m2 aside) | hide/unhide, suspend/restore 204; 401 without or with a wrong key; 404 when no key is configured |
| Price leaves out shipping (fable M8) | Not in this release (API has `landed_cost_J`, HUD shows embodied only) | |
| Energy model vs advertised (sol M6) | Not in this release | |
| Mechanics: sign-out kills agent key; 390 px overlap; no PUBLISH; feed reopens; no Factory label | **Closed** | journeys below |

## What held up
- **Private drafts on every path I tried.** Anonymous callers and another account get 404 on GET,
  validate-by-id, preview, publish, delete and loading into a ship. The draft is absent from the owner
  list and from the all list. The MCP tools `design_get`, `design_validate`, `design_list` and
  `design_preview` return "Design not found" or are not offered anonymously. A suspended account's
  published designs also go 404.
- **Withdrawn cargo.** A buyer still holds a design its author unpublished: quantity changes work,
  only the design read is 404, and the client draws a crate.
- **Moderation.** Suspend ends sessions and blocks sign-in. Restore allows sign-in again. Suspending
  an unknown id or the FOUNDER gives 404.
- **Upgrade rehearsal** (`scripts/upgrade.mjs`, `logs/upg-*`). On the newest hourly copy I seeded
  under the **live** code:
  - two password accounts, an agent key, sessions, a draft, a published design, a withdrawn design,
    and a design with unknown fields;
  - cargo on both ships, including another player's design.

  Then I upgraded to the candidate. Every pre-existing row of `players`, `agent_keys`, `ship_cargo`,
  `designs`, `design_owners` and `identities` was unchanged. Integrity and foreign keys were ok.
  Sessions and the agent key kept working over MCP. The old junk-field design was still readable and
  loadable. Drafts became private.

  Rollback: the live code started on the upgraded database without a restore, served everything
  (drafts public again, as documented) and read the design saved under the candidate. Rolling forward
  again was clean. The real live data has 3 legacy players with keys, no designs and no cargo, so the
  real upgrade risk is small.
- **Client, played** (production build, `shots/desktop/`, `shots/phone/`):
  - sign up from the form;
  - Starbase FACTORY action;
  - the factory with PUBLISH on its own row above TEST/SHIP/LOAD, at 390 px with no overlap, and
    "Published" under the name afterwards (anonymous GET then 200);
  - the agent panel with CLAUDE and JSON copies, both correct;
  - sign-out, after which the agent key still answers MCP (200), then sign in again, after which the
    panel offers KEYS and NEW KEY instead of minting one;
  - both bases live (one page and one stream each);
  - with the stream blocked (503), both bases switch to `polling`, keep 22 and 14 machines known and
    moving, and do not retry the stream within 30 s.

  The phone run (390x844, touch, DPR 2) passed every step above. A one-finger drag and a pinch move the
  camera at Starbase, Jezero and Korolev; mouse drag, wheel and right-drag do the same on desktop. The
  page stayed at scroll 0 and scale 1 throughout. My probe could not read the planet view's camera, so
  for the globe I rely on the touch review's numbers and the screenshots.
- **Headers.** `nosniff`, `strict-origin-when-cross-origin` and `X-Frame-Options: DENY` are on every
  response, including staging.

## What I could not check
- A real phone, iOS Safari or the X in-app browser: emulation only. The touch numerics are the
  separate touch review's.
- Load through Cloudflare. Whether cloudflared puts the client address last in `X-Forwarded-For`:
  every per-address limit above depends on it.
- A clean engine timing on a quiet host (load was 25 to 50 throughout).
- Preview cache eviction at its real ceiling (256 files): checked on the module with small limits.
