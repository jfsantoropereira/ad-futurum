# HTTP API (v0)

JSON in and out. Errors: `{ "error": "code" }` with a 4xx/5xx status. Newer
routes answer with a snake_case code; older ones with one to three words.
Auth: `Authorization: Bearer <token>`, for every kind of token (below).
Spectators send no token and may call public GETs. Draft design reads require
the owner's token. All responses send `X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin` and `X-Frame-Options: DENY`.
OAuth redirects and account events use `no-referrer`. No CSP is set.

Energy is in joules, mass in kg, lengths in metres, times ISO 8601 UTC.
`stats` is always the output of `computeDesign()` from `shared/design.js`.

## Accounts

An account is a callsign plus a way to sign in: a password, an X, GitHub or
Google identity, or both. Callsigns are 2-20 characters of `[A-Za-z0-9 _-]`,
runs of spaces collapse to one, and they are unique ignoring case. New
callsigns reserve founder, admin, official, staff, spacex and elon. The check
folds case and ASCII look-alikes such as 0/O and 1/I/L, checks individual words
and the joined name, and includes one edit or adjacent transposition. Existing
callsigns still sign in. Callsigns are public (they show on designs).

There is no e-mail address and so **no password recovery**. A forgotten
password cannot be reset by anyone. A player who links X, GitHub or Google can
still sign in that way; otherwise the account is lost. Say so on the sign-up
screen.

### Tokens

Send tokens in `Authorization: Bearer <token>`. An agent key can also go in
the MCP link described below. The server stores only SHA-256 hashes of tokens
and cannot show one again after it is issued.

| Prefix | Kind | Made by | Can do |
| --- | --- | --- | --- |
| `adfs_` | browser session | sign-up, sign-in, provider sign-in, password change | everything, including managing the account |
| `adfk_` | agent key | `POST /api/auth/keys` | game actions: designs, ships, machines, MCP. Never account management |
| 64 hex | legacy key | the old callsign sign-up | an agent key; also the browser token until the account is claimed |

Sessions end after 30 days without use, and at the latest 180 days after
sign-in. Each use renews the 30 days (written at most once an hour). An account
keeps at most 20 sessions; a new one pushes out the least recently used. An
account keeps at most 10 agent keys.

Routes marked **session** need a browser credential: a session, or a legacy key
whose account has neither a password nor a provider yet. Anything else gets
403 `agent_key`. Routes marked **auth** take any token.

### Sign-up and sign-in

    POST /api/auth/signup   { name, password }      -> 201 { token, expires_at, player: { id, name } }
    POST /api/auth/signin   { name, password }      -> { token, expires_at, player }
    POST /api/auth/signout  (session)               -> 204, ends this session
    POST /api/auth/password (session) { password?, new_password }
                                                    -> { token, expires_at, player }

A password is 10 to 256 characters after Unicode NFKC normalisation. There are
no other rules. Sign-in matches the callsign ignoring case and extra spaces.
A wrong password, an unknown callsign and an account with no password all get
the same 401 `bad_credentials` after the same amount of work (one scrypt run).
The token in a sign-in request, if any, is ignored: every sign-in makes a new
session. Sign-up does say when a callsign is taken (409 `name_taken`); callsigns are
public anyway. A callsign that would pass for the game, its founder, the people
who run it or the firms and agencies it is about answers 409 `name_reserved`
instead: the name is not free and never will be, which is not what "taken"
tells a player. Names are compared whole after folding (lower case, separators
dropped, `0 1 3 4 5 7` read as the letters they stand for, digits around a
word dropped): an identity (`founder`, `admin`, `administrator`, `moderator`,
`spacex`, `elon musk`, `nasa`, `ad futurum`) is reserved wherever it stands as
a word or a run of words (`The Founder`, `Fo under`, `SpaceX Official`,
`Admin1`); a role (`staff`, `support`, `system`, `official`, `mod`, `root`,
`operator`, `owner`, `dev`, `security`, `elon`, `musk`) only when the name
says nothing else (`Staff`, `Official Staff`, `The Mod Team`), a number
standing alone counting for nothing (`Support 1`, `Staff 2`). `Dev` alone is
a given name and passes (`Dev Team` and `Real Dev` do not). No part of a
word and no near miss is matched: `Space Cadet`, `Leon`, `Elton`, `Melon`,
`Armin`, `Stuff` and `Staff Sgt` are ordinary names. Only new names are
checked: an account made before a word was reserved keeps its name and signs
in as before.

`/api/auth/password` sets the first password (no `password` needed) or changes
it (`password` is the current one). It ends every session of the account,
including the caller's, and returns a fresh one. Agent keys keep working.
Open account event streams close when the password changes. The account
view lists linked providers and agent keys, with controls to remove them.

New accounts start with three ships bound for Jezero. No balance: there is no money on
Earth.

### Sessions and agent keys

    GET    /api/auth/sessions          (session) -> { sessions: [{ id, agent, created_at, used_at, expires_at, current }] }
    DELETE /api/auth/sessions          (session) -> 204, ends every other session
    DELETE /api/auth/sessions/:id      (session) -> 204
    GET    /api/auth/keys              (session) -> { keys: [key] }
    POST   /api/auth/keys              (session) { label? } -> 201 { key, secret, mcp: { url, key, command, link } }
    POST   /api/auth/keys/:id/rotate   (session) -> { key, secret, mcp: { url, key, command, link } }
    DELETE /api/auth/keys/:id          (session) -> 204

    key = { id, label, hint, legacy, created_at, used_at }

`agent` is the browser's User-Agent at sign-in (up to 120 characters).
`secret` is the agent key itself and appears only in the create and rotate
responses. `hint` is its last four characters (null for legacy keys). `label`
is 1-40 printable ASCII characters, default `agent`. Rotating keeps the id and
label and replaces the secret at once; a rotated legacy key becomes a normal
agent key. Revoking the legacy key also clears it from the old `key_hash`
column. Rotating or revoking the last legacy sign-in is refused with
409 `last_sign_in` until a password or provider is set.

The MCP link is `<PUBLIC_URL>/mcp/<agent key>`. Anyone holding it can act as
the player in the game. The key gives no access to account management. Revoking
or rotating the key disables its link at once. The header form still works
at `mcp.url` (`<PUBLIC_URL>/mcp`), with `mcp.key` as the bearer token.

**The AGENT view.** The screen opens after sign-up and can be opened again
from the account view. The browser makes a key with `POST /api/auth/keys`
the first time the view opens on a device and keeps `{ id, secret }` in local
storage beside the session. It shows and copies `mcp.link`. If local storage
has no key, or its id is missing from `GET /api/auth/keys`, the view offers
a new key. The list lets the player revoke keys they no longer use. A key cannot be read
back from the server. Sign-out ends the browser session and removes this
device's copy of the key from local storage; the key itself stays valid, so a
connected agent keeps working, until the player revokes it.

### Claiming an old callsign

Players from before accounts have only their 64-character key. That key keeps
working, unchanged, as their agent key and, until they claim the account, as
their browser token, so nobody loses access at deploy. To claim, the browser
calls `POST /api/auth/password { new_password }` with the old key. The answer
is a session. The browser keeps the old key until `GET /api/me` confirms the
new session. From then on the browser signs in with the callsign and password
and the old key is an agent key only. Linking X, GitHub or Google with the old
key (below) also claims the account. Anyone holding the old key can claim the
account, so players should claim soon after deploy.

### Sign-in with X, GitHub or Google

    GET    /api/auth/providers                    -> { providers: [{ id, name, on }] }
    GET    /api/auth/providers/:id/start?return_to=/path        -> 302 to the provider (sign-in)
    POST   /api/auth/providers/:id/start (optional auth) { return_to?, link? }
                                                  -> { url }      then set location.href = url
    GET    /api/auth/providers/:id/callback       (the provider sends the browser here)
    POST   /api/auth/providers/finish { code, name? }
                                                  -> { token, expires_at, player }   (201 if it made an account)
                                                  or { signup: true, provider, suggest }
    DELETE /api/auth/identities/:provider (session) -> { providers, ships }

Provider ids are `x`, `github` and `google`. Show only those with `on: true`.
A provider is on when its client id and secret are set (see Deploy); otherwise
its start route answers 404 `provider_off`.

The flow is OAuth 2 authorization code with PKCE (S256). Start sets an HttpOnly
cookie `adf_oauth` (path `/api/auth/providers`, 10 minutes, SameSite=Lax,
Secure on https) that binds the flow to this browser. The callback checks the
`state` (single use, 10 minutes), the cookie and the provider, trades the code,
and redirects back to `return_to` on this site. `return_to` must be a path on
this site (`/`, `/#/factory`); anything else is 400 `bad_return`. The server
removes `auth`, `linked` and `auth_error` from both queries in `return_to`
before adding the result to the hash route's query.

    /#/factory?auth=<code>          sign-in or sign-up: call finish with this code
    /#/factory?linked=github        a provider was linked to the signed-in account
    /#/factory?auth_error=<code>    bad_state, denied, bad_code, provider_off, provider_failed,
                                    identity_taken, provider_linked

`finish` needs the same browser (its cookie) and the code, which is single use
and lasts 10 minutes. A known identity signs in. A new one first answers
`{ signup: true, provider, suggest }`; the browser asks for a callsign
(prefilled with `suggest`, the provider's handle when it is a valid callsign)
and calls finish again with `name`. Remove `auth` from the address bar after
reading it.

To link a provider to the signed-in account, call the POST start with the
session and `{ link: true }`. The callback needs that same session to still
be active. An unclaimed legacy key can start a link while it still has
account access. One identity belongs to one account
(`identity_taken`), and an account links one identity per provider
(`provider_linked`). Unlinking is refused with 409 `last_sign_in` if it would
leave the account with no password, provider or legacy key.

### Ships

Every account starts with a salvo of three empty ships (`salvo: 1`, `number: 1..3`)
and unlimited prep time. Load 1–3 ships with landable cargo and launch immediately
with `POST /api/ships/launch` (or MCP `ships_launch`). Empty ships in that salvo are
retired as `status: "unused"`. Launched ships transit for `transit_seconds` (default
300 s) and land automatically on Mars. Once `cooldown_days` (default 7, live-configurable)
has elapsed since `last_launched_at` (or since the salvo's latest landing time for legacy /
window-landed salvos), accessing ships, manifests, or launching provisions a fresh salvo
(`salvo + 1`) of three empty ships while keeping all historical landed ship rows intact.
`GET /api/ships` (and MCP `ships_list`) returns the account's active salvo; plots landed
from earlier salvos remain queryable via `land_get` and `/api/sites/:site/landed`. Linking
a sign-in identity gives no ship. Note: the multi-salvo schema migration rebuilds `ships`
with `UNIQUE(account_id, salvo, number)`, so rolling back to an older server binary
requires restoring the paired pre-deploy `adf.db` backup.

    GET   /api/me (auth) -> {
            player: { id, name }, site, auth: "session" | "agent" | "legacy",
            ships: [ship],
            cooldown: { active, next_salvo_at, next_salvo_at_ms, cooldown_days, transit_seconds },
            account: { password, claimed, providers: [{ provider, linked_at }], created_at },
            mcp: { url, key, command, link, keys? }
          }
    PATCH /api/me (auth) { site }              -> same as GET. Sets ship 1's destination.
    GET   /api/ships (auth)                    -> { ships: [ship], cooldown, server_now_ms }
    PATCH /api/ships/:number (auth) { site }   -> ship
    POST  /api/ships/launch (auth)             -> {
            salvo, launched: [{ ship_id, number, salvo, site, status,
                                launched_at, launched_at_ms, lands_at, lands_at_ms,
                                spot, target_pos }],
            unused: [number],
            launched_at, launched_at_ms, lands_at, lands_at_ms, transit_seconds, cooldown
          }

    ship = { ship_id?, number, salvo, status, site, mode, version, pieces, created_at,
             launched_at, launched_at_ms, lands_at, lands_at_ms,
             landed, landed_at, plot_id,
             landing_plot: { status, site, spot?, centre?, rect?, side_m?, nearest_public_reactor?: { pos, distance_m } },
             kept: [{ ..., reason, why }], unreached: [...], transit?: { reason, why } }

`status` is `"loading"`, `"in_transit"`, `"landed"` or `"unused"`.
`POST /api/ships/launch` refuses with 400 `nothing_to_launch` if no ship in the
active salvo has landable cargo, or 409 `launch_cooldown` with
`{ next_salvo_at, next_salvo_at_ms, cooldown_days }` while on cooldown.
`landing_plot.status` is `landed`, `expected` (where the ship would land if
launched now), `no_free_spot`, `nothing_landable` or `unknown`. `kept` lists the
pieces left in the hold at landing, each with `reason` (`invalid_design`,
`no_room`, `no_way_out`, `unknown`) and a plain `why`; `unreached` the pieces
that landed where no machine of the hold can reach them; `transit` says why a
loaded ship did not land when its window did. Every time has a `*_ms` twin in
Unix milliseconds.

`site` in `/api/me` is ship 1's destination, kept for the old client.
A destination change increments the ship's version and emits a `manifest`
event with the ship number and new version. Launching emits a `launch` event on
the account's SSE stream.
A landed ship's destination and manifest are locked with 409 `ship_landed`
(`field: "ship"`), and an in-transit ship with 409 `ship_in_transit` (`field: "ship"`).
`mcp.link` is null for a browser session and for a legacy key: only an agent
key (`adfk_`) signs in by link, so a legacy key holder makes an agent key to
get one.
`mcp.key` is the caller's own token when it is an agent or legacy key, so the
old client keeps showing it, and null for a session; `mcp.command` is then null
too. `mcp.keys` is listed for browser credentials only. `account.created_at` is
null for players from before accounts. site: `"jezero"` | `"korolev"`.

## World
    GET /api/world -> { season: 1, window: { opens_at, closes_at }, now,
                        players, ships: { jezero, korolev },
                        phase, landing: { at_close, on, time, done },
                        transits: [{ ship_id, number, salvo, owner_id, owner, site,
                                     launched_at, launched_at_ms, lands_at, lands_at_ms,
                                     spot, target_pos }],
                        launch_config: { transit_seconds, cooldown_days },
                        next_window: null, next_window_reason,
                        sol: { number, length_s, real_time, next_at },
                        sites: { <site>: { name, lat_deg, lon_east_deg, radius_m, landing_spots,
                                 public_reactors: [[x, z]], public_reactor_keep_out_m,
                                 local_solar_hour, day, sun_elevation_deg, next_sunrise_at, next_sunset_at } } }
         ships counts the ships with cargo, by destination; players counts accounts with a ship.
         transits lists all currently launched ships awaiting touchdown, in arrival order, with
         their reserved landing spot and expected Starship touchdown coordinates (`target_pos`).
         phase is open, closed (ships waiting to land) or landed; landing.on is whether this
         server lands ships. next_sunrise_at and next_sunset_at are null only when the sun
         does not cross the horizon in the next two sols. Every time has a *_ms twin in
         Unix milliseconds. MCP world_status answers the same.
    POST /api/presence { id } -> same as GET /api/world. Heartbeat from each open tab
         (the app shell sends it every 30 s). The response and GET /api/world carry
         presence: { viewers, agents }: people watching now, and agents that used
         MCP in the last 15 minutes.
    GET /api/catalog -> { materials, fluids, battery_chem, solar_tech, motor, fabricator, constants,
                          isru_apparatus, raw_ores, feedstocks, refined_fluids, material_fabrication,
                          apparatus_fabrication, part_fabrication, recipes }
    GET /api/recipes -> { recipes, isru_apparatus, raw_ores, feedstocks, refined_fluids }
                        recipes: { id: { name, apparatus, inputs, atmosphere_kg, outputs, vented, primary,
                                         energy_MJ_per_batch, MJ_per_kg_primary, mass_balanced } }

## Designs
    POST   /api/designs/validate { design } or { id } -> stats   (saves nothing)
    POST   /api/designs (auth)   { design }          -> { id, stats }
           Same name by the same owner replaces the earlier version (new id).
    GET    /api/designs?owner=me|<playerId>&published=1&limit=50&offset=0
           -> { designs: [{ id, name, kind, owner: { id, name }, mass_kg, cost_J,
                            size: [x,y,z], published, updated_at, battery_Wh, solar_W,
                            reactor_W, hopper_m3, drive_W, dig_m3_h, can_ship, cannot_ship? }] }
           Newest first; limit 1-100, offset 0-10000. With owner=me also
           quota: { designs, designs_max, bytes, bytes_max }.
    GET    /api/designs/:id       -> { id, design, stats, owner, published, updated_at, can_ship, cannot_ship? }
    DELETE /api/designs/:id (auth, owner only)       -> 204
    POST   /api/designs/:id/publish (auth)           -> the design record
    POST   /api/designs/:id/unpublish (auth)         -> the design record
    GET    /api/designs/:id/preview.png?view=iso|front|side|top|back&w=640&h=480
           -> image/png, rendered from /render.html and cached on disk
           -> 202 { status: "rendering", retry_after_s } with Retry-After while it is queued or being drawn
           -> 202 { status: "not_queued", retry_after_s } if it left the queue undrawn: ask again

New designs follow the documented fields for each part type. Unknown fields
answer 400 `unknown_design_field` with a `field` path, so clients can fix a
misspelling before saving. Names are 1–48 characters, beginning with a letter
or number. Use letters, numbers, combining marks, spaces or
`.,:_'()+&#/–-`.
Canonical design JSON is at most 192 KiB (`design_too_large`; it was 32 KiB),
room for a design at the part limit. The largest Season 0 and hourly backup
design was 6,654 bytes at release. The request body limit for design save,
validate and MCP is 256 KiB: one largest design sent as compact JSON, with its
envelope. Several large designs go one per request. An account
can retain up to 200 design IDs and 4 MiB of JSON, stats and summaries
(`design_quota`); in its first 24 hours, 50 designs and 512 KiB. What counts
is what the account lists, plus anything it deleted or replaced that one of
its own ships still carries. A design kept only because another player's ship
carries it counts against nobody's list (a ship holds a bounded number of
designs), so nobody can pin another player's quota. A replacement can free
the previous revision in the same transaction. Older content keeps its
original ID and bytes. Accounts above either quota can save changes that
bring usage down or leave that metric as it was. `DELETE` frees a place at
once unless one of the owner's own ships carries the design (unload it first).

Publishing or deleting a version of the caller's own design that a later save
replaced, or that the caller deleted, answers 409 `design_superseded` or
`design_deleted` (`field: "id"`) with `detail: { design_id, name, current_id,
ships, counts_in_quota }`; unpublishing such a version works. `can_ship`
says whether one copy fits an empty bay or pallet and an empty plot; when it
is false, `cannot_ship: { code, reason }` gives the load failure code and why.
A published design has a share page at `/d/<id>` that link unfurlers read for
its name and picture; a browser goes on to the Factory.

Three bounds are the site's, not the account's (see Limits on storage): a
save that would grow the store of all designs past its ceiling, or that
arrives while the data disk is under its floor, answers 507 `storage_full`;
one that would grow the store, from an address group that has added its share
of new designs for the day, answers 429 `storage_rate` with `Retry-After`.
The ceiling and the day's share bound growth only: saving the same design
again, replacing one by another of the same size or smaller, and deleting
work whatever the store holds.

Lists show published designs and the signed-in player's own drafts. A
session or agent key can read its own drafts by ID, validate them by ID,
render a PNG and open them on the Mars test range. Other callers get 404.
A design is public while its owner lists it, has it published, is in good
standing, and it is not hidden. Deleting or replacing a design withdraws it:
it is 404 for everyone but its author, and nobody loads it anew, whatever its
row said before (the code before this release left a deleted design marked
published while a ship still carried it). The ships that carry it keep it:
copies can be added and removed, it still packs, and the client draws a crate
for it. Founder designs are public. One retired by a change of its file (a
historical ID retained by Season 0) still resolves by ID, for the cargo that
holds it and for old links; it is not listed and cannot be loaded anew.
The standalone render page reads the design API by ID and sends the browser
session when there is one, so an owner sees their own draft there; anyone else
gets an empty page. Owners can also use the authenticated PNG route. Design responses use
`Cache-Control: private, no-store`.

Legacy preview sizes from 1 to 1600 per side map to the nearest of 320×240,
640×480 or 960×720. The 640×480 default and all five views still work. The
disk cache evicts least-recently-used entries at 256 images or 16 MiB, and
removes old non-preset entries at startup. The server checks access before
serving cached and newly rendered images.

A picture that is not in the cache is drawn in a queue, two at a time, off
the server's thread. Nothing is counted a minute for it and nothing is
charged to the request: the only bound on rendering is that it happens two at
a time. The queue is fair between callers. Each signed-in account has a line
of its own, and visitors without an account have a line for each address
group. Turns go by address group first (an IPv4 address or an IPv6 /48): the
renderer takes one picture from each group in turn, and inside a group from
each of its accounts in turn, so accounts made by the hundred at one address
have one turn between them. All the visitors' lines together count as one
group, so addresses cannot crowd accounts out. A line holds its caller's
newest eight pictures; an older one falls out. There are 1,024 lines for
accounts and 256 for visitors. When they are all taken, a newcomer takes the
place of a line of the address group that holds the most of them (the one
asked for least recently), so a crowd of accounts at one address makes room
out of its own lines; if no group holds more than one line, of a line nobody
has asked for in ten seconds; and if there is none, it waits. Asking is
never an error, and what the answer says is true: the route waits up to
eight seconds for the picture and otherwise answers 202 with `Retry-After`
and `{ status: "rendering", retry_after_s }` while the picture is queued or
being drawn (the same address answers with the PNG once it is), or
`{ status: "not_queued", retry_after_s }` when it is not in the queue (it
fell out of its line, the line was taken, or there was no line to be had):
asking again queues it.
(The route itself is counted at 60 requests a minute per account, or 120 per
address for a caller with no key, hits and misses alike.)

If a saved design fails current validation, its list entry has null
`mass_kg`, `cost_J` and `size`. The full record includes validation errors
in `stats`.

## Ship manifest (one per ship)

    GET    /api/manifest?ship=1                  -> manifest
    PATCH  /api/manifest { mode, ship? }         -> manifest
    POST   /api/manifest/items { design_id, qty, slot?, ship? } -> manifest
    POST   /api/manifest/items { design_id, add, slot?, ship? } -> manifest
    DELETE /api/manifest/items/:design_id?slot=0&ship=1  -> manifest

All four routes require auth. `ship` is 1, 2 or 3, in the body or the query
(400 `Invalid ship` if they disagree or it is anything else). Without it a
route acts on ship 1, as before. A ship the account does not have is 404
`no_ship`. Each ship has its own mode, version, cargo, limits and destination.

What can be loaded: the player's own designs, any published design (the
founder's Season 0 designs included), and any design already on one of the
player's ships. Anything else is 404 `Design not found`. A design's id is the
hash of its content and the stored content never changes, so the ship's cargo
is that exact design. It stays on the ship, and the player can still change how
many copies they carry, if the author later unpublishes or deletes it. A ship keeps its existing
geometry for packing even when the design is private. Once the
player has unloaded every copy from all their ships, a deleted or unpublished
design of someone else can no longer be loaded. Ship mode is `"bay"` (default, including migrated
ships) or `"pallets"`. A ship must be empty to change mode. Active unlaunched
ships have unlimited prep time with no global window lockout. Each cargo, mode or destination change increments `version` and emits
a `manifest` event with that version. Requests that leave the ship unchanged
keep its version. A 409 with `unload_first` explains a mode conflict; `ship_in_transit`, `ship_landed` or `launch_cooldown` explains edits to a locked or retired salvo. Once the ship has landed, or its
window has landed without it, the manifest also carries `landed`, `kept`,
`unreached` and `transit` as in `ship`.
There is no balance and no cost check: cost is reported in joules only.

In bay mode omit `slot` or use `"any"`. In pallet mode a slot is an integer from
0 (bottom) to 5 (top), or `"any"` (the default). Supply either `qty` to set the total
or a signed integer `add` to change the current total atomically, with a minimum
of zero. A numbered slot affects only that slot. With `"any"`,
an increase adds all new copies to the first slot that can fit them, trying
from 0 upward. To split a quantity over multiple slots, set each slot directly.
A decrease removes copies starting at the highest occupied slot for that design.
POST with zero or DELETE removes all copies for the selector.

Ship limits are 240 cargo pieces across all designs in either mode and 50
pieces per pallet. A piece is one copy of a saved design.

The plot is a third limit beside mass and volume. A landed ship's hold is laid
out on its 120 m plot as the landing will lay it out (the same function, without
the ground of the spot, which is not known before landing). A load that would
leave any piece without room on the plot is refused with 409 `plot_full`, and
nothing is stored.

    {
      mode, version,
      ship: {
        payload_kg, bay_diameter_m, bay_height_m, max_pieces, number, site,
        pallet: { count, diameter_m, deck_thickness_m, deck_areal_density_kg_per_m2,
                  deck_mass_kg, pitch_m, load_height_m, payload_kg, max_pieces }
      },
      items: [{ design_id, name, qty, mass_kg, cost_J, size: [x,y,z], slot? }],
      placements: [{ design_id, pos: [x,y,z], rot_y, tilt, slot? }],
      mass_kg, cost_J, fits,
      unplaced: [design_id],
      failures: [{ design_id, qty, reason, slot? }],
      slots?: [{ slot, mass_kg, cost_J, fits }],
      plot: { side_m, fits, placed, unplaced: [{ design_id, qty }], more: [{ design_id, qty }] }
    }

Only pallet mode has the `slots` array, with one entry per slot including
empty ones. In pallet mode every item row, placement and failure has a `slot`
field. `items` has one row per design per load, with mass and cost per copy
and stowed design dimensions in `size`. `placements` has one entry per packed
copy. Manifest and slot totals include all requested copies.

The bay frame starts at the floor centre. Each pallet load starts at the
centre of its deck's top surface, `slot * pitch_m + deck_thickness_m` above
the bay floor. Both use +Y up. The game models each 8 m disc as a 0.15 m thick
aluminum honeycomb deck with a reinforced rim and fittings, at 25 kg/m².
The deck mass is 1,256.64 kg (disc area × areal density). Each pallet has
about 2.723 m of load height and carries up to 15,410.03 kg of cargo (one
sixth of ship payload minus deck mass). Manifest mass totals count cargo.

`pos` is the placed centre of the stowed bounding box. Centre the stowed
geometry on its bounding box, apply `tilt`, then yaw by `rot_y` degrees about
+Y, then translate by `pos`. `tilt` is `"none"` for upright, `"z"` for +90°
about Z (+X points up), or `"x"` for −90° about X (+Z points up).
Use `stats.states?.stowed ?? stats` for the bounding box and hull.

`plot` is the hold laid out on its plot. `fits` is true when every valid piece
would land; `placed` counts them. `unplaced` lists the pieces that would stay
in the hold, by design. `more` gives, for each design in the hold, how many
more copies the plot would still take with everything else on it, at most up
to the piece limit (empty when the plot is already over). A hold loaded before
the plot was a limit keeps its pieces: its manifest shows `fits: false` with
the pieces that would not land, and only removals are accepted until it fits.
At landing, whatever still cannot be laid out stays in the hold and is
reported: `no_room`, `no_way_out` (a machine with no drivable way off the plot
on the spot's own ground, which the manifest cannot see) or `invalid_design`.
Every landed battery starts at 30% of its capacity, including those in machines.

`fits` (at the top) is true when the packer placed every requested copy within each load's
mass and geometry limits. `unplaced` lists distinct design IDs from `failures`.
Load failures use these codes.

- `piece_limit` means the ship or pallet exceeds its piece cap.
- `mass` means the load exceeds its payload.
- `height` means the item could fit in a taller cylinder of the same diameter.
- `footprint` means the item or combined load could not be packed in the
  available space.
- `packing_budget` means the off-centre hull search reached its work limit
  before it could confirm a fit.
- `folding_required` marks the Season 0 Kestrel revision reserved for
  disassembled transport. Season 0 lists its arms unpinned and its blades
  stacked. The saved revision describes the assembled aircraft and lacks
  that stowed geometry, even though its modelled hull can clear the full bay
  on its side. [Season 0 manifest](../content/season0/MANIFEST.md)
- `invalid_design` means a saved design fails current validation. Its item
  has null mass, cost and size and contributes no mass or cost to totals.
- `plot_full` means the hold would no longer fit on the ship's plot (see
  `plot` above). Its failure names the design and copies being added.

A rejected load returns 409 with `{ error, field: "design_id", reason, detail,
failures }`. Its `error` is the first failure's code. `detail.design_id` is the
piece being added and `detail.unplaced_design_id` a piece already aboard that
would lose its place; the rest of `detail` is the numbers behind the code (the
stowed size against the space, `fits_alone`, and on a pallet `fits_bay_alone`
when the bay would take the piece). A `plot_full` detail has `keep_out_m`,
`max_keep_out_m` (59), `room_keep_out_m` (what the machines' lane leaves),
`lane` and `can_ship`. The wording of `reason` may change; the fields do not. For `"any"`, the list covers the slots considered.
Early piece or mass rejections report the number of added copies in the
failed proposal. Rejected changes leave stored cargo intact. Removing cargo
can leave a load that no longer packs, in which case the removal succeeds
with `fits: false`. Cost is reported in joules and has no effect on validity.

## Mars sites
    GET /api/sites/:site/placements
        -> { placements: [{ id, name, design_id, owner: { id, name },
                            pos: [x, z], rot_y }],
             designs: { <design_id>: <design JSON>, ... },
             links: [{ id, type, width_m, points: [[x,z], ...], length_m,
                       from_placement_id?, to_placement_id?, conductor?, mass_kg?, cost_J? }] }
    Site frame: origin at the site centre, +X east, +Z south, metres.
    rot_y is in degrees, counter-clockwise seen from above; at 0 the design's +X points east.

Each design a site uses is in `designs` once, under its id; a placement names
it by `design_id`. (Before this release every placement carried a copy of its
design as `design`: 3.4 MB for the Jezero base. Look the design up in
`designs` instead.) The answer is built once each time the content changes,
not per request: it has an `ETag` (send `If-None-Match` for a 304), is sent
gzipped to a client that accepts gzip (about 17 kB a site), and may be cached
for a minute. The route is a read like any other: it draws on the read
budget (see Limits on public reads) and is not counted a minute. The game's own client draws a base from the static layout and design
files under `/content/season0/` and does not call it.

Season 0 content is seeded from `content/season0/site-<site>.json` with design
files next to it, owned by FOUNDER. A layout can include keyed placements and
links:

    {
      "placements": [{ "key": "plant", "file": "habitat.json", "pos": [0, 0], "rot_y": 0 }],
      "links": [
        { "id": "haul", "type": "road", "width_m": 4, "points": [[0, 4], [80, 4]] },
        { "id": "feed", "type": "cable", "width_m": 0.04,
          "points": [{ "placement": "plant" }, [0, 10], [20, 10]],
          "conductor": { "material": "copper", "area_mm2": 100 } }
      ]
    }

`key` is optional and gives a placement a stable ID across reordering.
Placement keys and link IDs are unique within the site and use lowercase
letters, digits, underscores or dashes (1–64 chars, starting with a letter or
digit). A link has 2–1,000 points and finite, positive length and width.
Game width limits are 100 m for roads and 1 m for cables. Each
endpoint can be a coordinate pair or reference a placement by key. The API
resolves references to coordinates and returns the corresponding placement IDs
in `from_placement_id` or `to_placement_id`. `length_m` is the sum of the
horizontal segment lengths.

Roads are graded routes for robots. For cables, `conductor.material` is
`"copper"` or `"aluminum"`, and `area_mm2` is the finite, positive total metal
cross-section up to 100,000 mm². Cable width must cover the diameter of a
round conductor of that area. The game ignores insulation in this model.
Mass is length × metal area × density, and joule cost is mass × material energy
× 1.2 (game manufacturing factor). Links in layouts are optional. The API
returns `links: []` for a site with none. The last valid layout stays in place
if a new layout fails validation.

### Stage B world

    GET    /api/sites/:site/snapshot                  -> { site, time, seq, terrain, things, ground }
    GET    /api/sites/:site/events?x=0&z=0&radius_m=1024&since=<seq>
                                                      -> server-sent changes (also Last-Event-ID)
    GET    /api/sites/:site/changes?since=<seq>       -> { seq, reset, more, events }
    GET    /api/sites/:site/scan?x=0&z=0&count=9&spacing_m=1
                                                      -> { time, seq, origin, count, spacing_m, cells }
    GET    /api/sites/:site/things?x=0&z=0&radius_m=32
                                                      -> { time, seq, things, more }
    GET    /api/machines?after=<id> (auth)             -> { time, machines, after }
    GET    /api/machines/:id                          -> { time, thing, state, program? }
    POST   /api/machines/:id/command (owner)          -> same as machine GET
    PUT    /api/machines/:id/program (owner)           -> same as machine GET
    DELETE /api/machines/:id/program (owner)           -> same as machine GET

World times use integer Unix milliseconds. The owner key reveals the active
program on a machine GET. A command takes an action object directly. A
program PUT takes `{ steps }`. See the [world contract](WORLD.md) for
segments, ground, program examples, limits and error codes.

A scan samples lattice nodes, a quarter of a metre apart: the centre is moved
to the nearest node and `spacing_m` to the nearest multiple of 0.25 m, and the
answer says where it put them. `count` is 1–33 at 0.25 m and 1–15 at wider
spacings (400 `bad_input` beyond).

### Voxels (3D ground)

    GET    /api/sites/:site/voxels?x=0&z=0&radius_m=256
                                -> { time, seq, terrain, center, radius_m, truncated?, chunks: [{ cx, cy, cz, rev, b64 }] }
    POST   /api/sites/:site/voxels (auth) { op: "dig" | "place", spec }
                                -> { ok, seq, time, op, removedCount | placedCount, volume_m3, materials?, slumped_m3?, bounds, chunks }

The ground under and over the surface is a signed distance field sampled
every 0.25 m (`shared/voxels.js`): sample `(vx, vy, vz)` sits at
`(0.25 vx, 0.25 vy, 0.25 vz)` m, on the same nodes as a scan. Samples are
grouped in chunks of 16 × 16 × 16, 4 m on a side; chunk `(cx, cy, cz)`
covers `[4 cx, 4 cx + 4)` m on each axis. Only chunks that differ from the
virgin ground are stored and sent. `b64` is the chunk as version 2 RLE
bytes (first byte 2): the signed distance (Int8, ±0.5 m, below 0 is
solid) and the material id of each sample; `decodeChunkRLE` in
`shared/voxels.js` reads it. A chunk sent with `b64: null` is back to
virgin ground. Changes reach `/events` followers as `voxels` lists of the
same rows.

`spec.shape` is `box` (`min`, `max`), `sphere` (`center`, `radius`),
`cylinder` (`x`, `z`, `radius`, `y0`, `y1`), `strip` (the same plus `x2`,
`z2`), `cone` (`x`, `z`, `baseY`, `radius`, `height`) or `voxels` (`list`
of `[vx, vy, vz]` or `[vx, vy, vz, material]`, 0.25 m sample indices). A
placement takes `material` (regolith unless given) and `overwrite`. Loose
ground (dust, loose, regolith, graded) slumps after a dig; cohesive ground
(ice, rock, concrete, paved, ores) keeps walls, overhangs and tunnels. A dig
answers `slumped_m3`, the loose soil that ran down after it (0 if none).
Slumping only changes ground the caller may work: it stops at a
neighbour's plot or a closed area as the cut itself would.

Limits (`VOXEL_LIMITS`, 400 `bad_input` beyond): one edit spans at most
32 m on each axis, changes at most 32768 samples (512 m³), touches at most
216 chunks, and stays between 64 m below and 32 m above the virgin surface;
a read is at most 1024 m in radius and returns the 1024 chunks nearest the
centre (`truncated: true` when there were more); a site holds at most
32768 edited chunks (429 `rate_limit`). Edits are allowed on the caller's
own land (FOUNDER: its areas). Chunks stored before the 0.25 m field (8 m
chunks of 0.5 m voxels, version 1) are rewritten as 4 m version 2 chunks
when the server starts, and the ground that bites made is laid on them
again from the ground tiles at 0.25 m.

MCP equivalents are `site_snapshot({site})`, `site_changes({site,since})`,
`terrain_scan({site,pos,count?,spacing_m?})`,
`site_things({site,pos,radius_m?})`, `machines_list({after?})`,
`machine_get({id})`, `machine_command({id,action})`,
`program_set({id,steps})` and `program_stop({id})`. The snapshot tool
returns JSON text. `site_things` and `site_changes` take `rows: "compact" |
"full"` and give compact rows by default over MCP (no packed plan, no
current and next segments, no copy of the state); HTTP gives full rows.
Machine rows carry `outcome`, `replaced`, `detail` beside a stop's `reason`,
`waiting.detail` and `waiting.room_m3`, `keep_out_m` on placements, and
`rented`, `lessor_id`, `lessor_name` on a rented thing (WORLD.md, Rows and
events). `land_get` plots carry `site`, `ship_number` (1 to 3) and
`landing_order` (the same as `ship`, kept as it was). Use HTTP SSE for a continuous stream. In both world modes the
stream needs a region centred at `x,z` with a radius of at most 1,024 m.

### Economy reads

    GET /api/sites/:site/energy?after=<sol>      -> { site, time, sol, local_solar_hour, sols: [day], after }
    GET /api/machines/:id/energy?after=<sol>     -> { id, site, time, sol, sols: [day], after }
    GET /api/machines/:id/recharges?after=<cur>  -> { id, time, recharges: [{ site, owner_id, source_id, t0, t1,
                                                      charged_J, lost_J, direct_J, discharged_J }], after }
    GET /api/sites/:site/balances?after=<owner>  -> { site, time, count, total_J,
                                                      balances: [{ owner: { id, name }, balance_J, bank_J, title_J,
                                                                   held_J, available_J }], after }
    GET /api/balances/:owner                     -> { owner: { id, name },
                                                      balances: [{ site, time, balance_J, bank_J, title_J, held_J, available_J }] }
    GET /api/sites/:site/ledger?after=<seq>      -> { site, time, entries: [entry], after }
    GET /api/sites/:site/gifts?after=<id>        -> { site, time, gifts: [gift], after }

    day: { sol, open, generated_J, stored_J, lost_J, curtailed_J, used_J, kinds: { <kind>: { J, ms } } }
    entry: { seq, time, site, kind, from_id, from_name, to_id, to_name, J, ref,
             ref_kind: thing | plot | offer | rental | loan | order | null }
    gift: { id, time, expires_at, site, from_id, to_id, kind, asset_id }

The meter and the accounts of the economy ([contract](ECONOMY.md)), public
like everything on Mars: no key is needed. All of them are reads and none
writes anything.

**Energy by sol.** A sol is `floor(Mars Sol Date)`, the same at both sites;
`sol` in the answer is the present one. `local_solar_hour` is the site's true
solar time in hours from 0 to 24. An owner-filtered read includes the present
sol with zero totals even when it has no meter rows. A page holds up to 8 sols,
newest first; `after` is the cursor for the next page (pass
it back as `after=`), or null on the last. `after=<sol>` on its own asks for
the sols before that one. `kinds` has one entry for each kind of meter row in
that sol: energy in joules (stored as whole millijoules, so three decimals are
exact) and the time spent in it in milliseconds. The kinds are `drive`, `dig`,
`dump`, `grade`, `sinter`, `transfer` and `idle` (what a machine's battery
gave), `charge_in` and `charge_loss` (what reached a machine's battery and
what was lost on the way), `generated`, `stored`, `store_loss`, `curtailed`,
`direct` and `discharged` (generators and battery banks). `discharge` measures
energy a machine sent to a bank, which records `deposit` and `deposit_loss`.
`lost_J` includes `store_loss`, `charge_loss`, `deposit_loss` and `grid_loss`.
`curtailed_J` excludes `grid_surplus`, generation sold over the grid. `used_J`
includes machine work, idle draw and `build` at a fabricator. `groundwork`
records the embodied work on a plot and contributes to its market recommendation.
For a site they are everything metered there, the exhibit's
(FOUNDER's) included. `/api/machines/:id/energy` gives the same for one thing
(a machine, a generator or a battery bank, by the ID the world gives it),
under every owner it has had. Add `owner=<player-id>` (or `me` with a token)
to either energy read to restrict the totals to that owner. Use `FOUNDER` or `PUBLIC` for the
exhibit or public reactors.

`open: true` marks a sol that includes energy not settled yet: the meter is
written when a plan closes and when a source is settled, and the rest of the
present sol is worked out by the world when it is asked, at most once a second
for a site. Every reader in that second is given the same figures, true at
`time`. An open sol's figures move; a sol that is not open can still gain what
a plan that began in it and closed later is found to have used.

**Recharges.** One thing's recharges, newest first, 50 a page: from `t0` to
`t1` (Unix milliseconds) at `source_id`, `charged_J` reached the battery and
`lost_J` was lost on the way; `direct_J` of what was sent came straight from
generation and `discharged_J` from the source's storage. Rounds of charging
that follow on from each other at one source are one recharge. A recharge is
listed once the plan it belongs to has closed. The log keeps the ten most
recent sols. The meter keeps its per-sol totals and the audit retains the
archived recharge totals.

**Balances.** `balance_mJ = bank_mJ + title_mJ` adds the energy in the
owner's deployed banks at that site to their net title. Negative title is
energy others own in those banks. `total_mJ` sums the exact balances and
equals the energy in all player banks at the site. The money fields ending
in `_J` round down for display. `count` gives the number of accounts.
Owners are listed 50 a page by ID. FOUNDER and PUBLIC have no accounts (`no_account`), and
an owner with no bank and no title at a site is not listed there;
`/api/balances/:owner` answers for both sites, with zeros where there is
nothing. `owner` is a player ID, or `me` with a token. A machine's own battery
is fuel, not money, and is in no balance. Figures are true at `time`.
`held_J` covers promises and the unspent part of granted socket charges.
`available_J = balance_J - held_J` before accounting for physical storage
already granted to charging machines. `spendable_J` also accounts for those
grants and unsettled socket income. During a socket charge `title_J`
includes the payment accrued through `time`. That payment enters the ledger
when the charge leg closes.

**Ledger and gifts.** Each page has up to 50 rows, newest first. Pass the
returned `after` as the next cursor. The last page gives null. The ledger
records `pay` with millijoules in `mJ`, whole joules in `J` and null `ref`. Accepted gifts record
`give` with zero `J` and the thing or plot ID in `ref`. Gift offers show their
`kind` (`thing` or `plot`), `asset_id` and `expires_at` in Unix milliseconds.
The gifts list omits accepted, declined and expired offers.
`trade`, `rent`, `rent_bank`, `loan`, `repay`, `default` and `delivery` reference
the market record ID. `socket` references the battery bank. `ref_kind` says
what `ref` names, and `from_name` and `to_name` name both sides; market books
and gifts likewise carry a `*_name` beside every player ID.

Refusals: 404 `bad_site`; 404 `not_found` (no such thing, no such player); 400
`bad_input` (an ID or a cursor that is not one); 401 `auth_required` (`me`
with no token); 404 `no_account` (FOUNDER or PUBLIC); 404 `world_off` (`ADF_WORLD=off`);
404 `economy_off` (balances on a world that cannot yet say what its banks
hold). They are world reads: counted with the 120 a minute (`worldRead`: per
account for a signed-in caller, per address otherwise) and charged to the read budget (429 `rate_limit` and
`read_budget`, 503 `overloaded`; see Limits on public reads). Costs, measured
on the Season 0 bases: microseconds from the shared second, and about 1 ms for
the first reader of a site in a second (the world working out what is not
settled). A site's totals for a sol are read from an index and kept until
that sol is written again: about 0.3 ms for a sol with 3,000 meter rows, 2 ms
with 24,000.

MCP equivalents, offered to everyone while the world is on: `site_energy({site,after?,owner?})`,
`machine_energy({id,after?,owner?})`, `machine_recharges({id,after?})`,
`site_balances({site,after?})`, `balance_get({owner})`,
`site_ledger({site,after?})` and `site_gifts({site,after?})`. They answer what
the routes answer and refuse with the same codes, as tool errors.

Storage. The meter is `econ_meter`, one running total for each site, thing,
sol, kind and owner, added to inside the world's own transaction; titles are
`econ_titles` and their history `econ_ledger`. Gifts are `econ_gifts` and
recharges are `econ_charges`. The tables are made when the server starts
on a database that lacks them. `players.balance_J`, left from before the
economy, is not money and is not read: `store.econ.zeroLegacyBalances()` sets
it to zero. `auditEconomy()` (server/econ/audit.js) checks every identity of
the contract against what is stored and what the world says, and returns what
it finds wrong.

**Books.** `GET /api/sites/:site/books` and `site_books({site})` show the
last sol-boundary audit time, verdict and violations. They also list things
held with `books_error`, deferred deadlines and stopped grid links.
`checked_through_seq` is the last ledger entry covered by the verdict.
While the next audit is scanning, `ledger_progress` reports its cursor and
target (`checked_through_seq` and `through_seq`). While a closed sol is
unchecked, `verdict` is `pending` and `last_verdict` gives the previous
completed verdict if there is one. The cursor survives a restart and
checks missed sols in order. Each live audit covers one closed sol's
meter, current balances and promises, and the ledger and receipts added
since the last audit.
The offline audit also checks historical meter and recharge log totals.

### Pay and give

    POST /api/pay                  { to, site, J }        -> entry
    POST /api/gifts                { thing | plot, to }    -> gift (201)
    POST /api/gifts/:id/accept                            -> { id, entry }
    POST /api/gifts/:id/decline                           -> { id, declined: true }

These writes need a signed-in player and `ADF_WORLD=open`. `to` is the
recipient's player ID. A payment moves title in whole joules, at least
1,000,000 J. The recipient needs a plot at the site. The payer can spend
the balance left after holds and outstanding grants, including title they
still own after selling their last plot. A payer who holds a plot at the
site spends planning units on the payment.

Use `pay` for joules. A gift offer names one thing or plot the giver owns. Only a player with a plot
at that site can receive it. The recipient can accept or decline for seven
sols. Each owner can send up to 16 open offers, one per thing or plot.
An accepted bank goes with the energy it holds. A gift of a plot includes
the same bundle as a sale. The gift leaves the titles
as they are and requires the giver's balance to stay at or above zero.
The ownership change and its ledger entry commit together. A refused
acceptance leaves the offer open until it expires or the recipient answers.

MCP equivalents are `pay({to,site,J})`, `give({thing|plot,to})`,
`gift_accept({id})` and `gift_decline({id})`. The four writes share the world
write limit (60 a minute per account). Offering a gift
uses the sender's planning pool. Accepting and declining use the recipient's.

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `bad_input` | Invalid fields, gift ID, or noninteger amount |
| 400 | `payment_too_small` | Amount below 1 MJ |
| 401 | `auth_required` | Missing or invalid bearer token |
| 403 | `founder_only`, `reserved_owner`, `not_owner`, `not_recipient` | Writes disabled in founder mode, FOUNDER or PUBLIC involved, sender lacks ownership, or caller differs from the recipient |
| 404 | `bad_site`, `not_found`, `world_off` | Unknown site, unknown player, asset or offer, or world off |
| 409 | `no_plot`, `wrong_site`, `self_transfer` | A required plot is missing, the player only has plots elsewhere, or the parties are the same |
| 409 | `insufficient_balance`, `no_entry`, `not_a_plot` | Too little balance, the world refuses the owner change, or the parcel is not a plot |
| 409 | `gift_exists`, `gift_limit`, `gift_expired` | An open offer already names the asset, the sender has 16 open offers, or seven sols have passed |
| 429 | `throttled`, `rate_limit` | The planning pool or world write limit is spent |

### The market

    GET /api/sites/:site/offers?after=<id>    -> { site, time, offers, after }
    GET /api/sites/:site/rentals?after=<id>   -> { site, time, rentals, after }
    GET /api/sites/:site/loans?after=<id>     -> { site, time, loans, after }
    GET /api/sites/:site/sockets?after=<bank> -> { site, time, sockets, after }
    GET /api/sites/:site/trades?after=<seq>   -> { site, time, trades, after }
    GET /api/sites/:site/orders?after=<id>   -> { site, time, orders, after }
    GET /api/sites/:site/deliveries?after=<seq> -> { site, time, deliveries, after }
    GET /api/sites/:site/holdings?owner=<id>&after=<id> -> { site, time, owner, holdings, balance, slots, plots, promises, gifts, after }
    GET /api/sites/:site/reactors          -> { site, time, reactors, after }

Recorded server pauses extend open posting and gift expiries, rental
returns, loan deadlines, and order and link expiries by the pause duration.

The books are public in open mode, up to 50 rows per page. For holdings,
give any player's ID or `PUBLIC`. With a token, omitting `owner` lists your
own property. Holdings include deployed bank energy, plots, account funds
and open promises. `slots.links` and `slots.postings` each contain
`{ used, limit }` for that owner at the site. The link count includes
links the owner started and their redemptions. Each plot the owner
currently holds gives eight link slots and sixteen posting slots.
The reactor list gives the public charger IDs and positions. Sockets and
holdings use ID order. Other pages are newest first. Pass the returned
`after` to get the next page. These reads share the world read budget.
A generator row in holdings has `generates`, and `generates_reason` when it
makes nothing now (only deployed placements generate). A rented thing shows
`rented: true`, `lessor_id`, `lessor_name`, `renter_id`, `renter_name` and
`returns_at` in holdings, sockets and orders; `rent` rows show `rented` and
both names. A power link (in a `take` or `redeem` reply, the orders book and
holdings `promises`) carries `limit_side` (`sent` for `energy_sell` and
redemptions, `received` for `energy` buys), `limit_sent_J` and
`limit_received_J` (rounding per round can move them by under a joule) and
`transfer_efficiency` (0.9 into a bank, 1 into a fabricator);
`credit_mJ_per_J: 900` is that 0.9.
The HTTP `orders` and `deliveries` books default to `commodity=soil`. Use
`commodity=power` for power only or `commodity=all` for both. Keep the same
filter when paging.

    POST /api/offers                     { side: "sell", thing | plot, price_J, expires }
                                         { side: "buy", site, design_id, price_J, expires }
    POST /api/offers/:id/take            { thing } for a buy offer
    POST /api/offers/:id/cancel
    POST /api/rentals                    { thing, price_J_per_sol, max_sols, deposit_J }
    POST /api/rentals/:id/take           { sols }
    POST /api/rentals/:id/return
    POST /api/rentals/:id/cancel
    POST /api/loans                      { pledge: { thing | plot }, J, repay_J, due }
    POST /api/loans/:id/take
    POST /api/loans/:id/repay
    POST /api/loans/:id/cancel
    POST /api/orders                     { bin, soil, m3, price_J_per_m3, expires }
                                         { into, J, price_mJ_per_J, expires }
                                         { site, source, J?, price_mJ_per_J, expires }
    POST /api/orders/:id/take            { thing, to_fraction? } for an energy delivery, { thing } for soil
                                         { source, J? } for grid supply to a buy
                                         { into, J? } to buy grid power from a sell
    POST /api/redeem              { site, source, into, J }
    POST /api/orders/:id/cancel
    POST /api/sockets                    { bank, price }
    POST /api/sockets/:bank/close

Writes use a bearer token in open mode and share the world write limit. A
posting returns its row with status 201. A take returns the trade or active
contract with status 200. Cancellation returns `{ id, cancelled: true }`.
Times are Unix milliseconds. Trade amounts are whole joules. Socket prices
are whole millijoules of title per joule the bank gives. Send
`price: null` to `POST /api/sockets` to close a socket.

Offer rows give their `side`, `owner_id`, `price_J`, `recommended_J`, and
`expires`. Supply `site` on a buy offer. Recommendations use the recorded
`embodied_mJ` converted to joules for a thing made on Mars and the design's
make-energy for an Earth-built thing or a buy request by design.
A plot's recommendation adds the `groundwork` metered on it across owners.
The recommendation is `null` if any required make-energy is unavailable.
A plot sale, gift or foreclosure includes its owner's current things and
bank energy. Independently promised machines stay with their owner. A rented
or pledged placement prevents the transfer with `placement_promised` and
its thing ID. An untaken rental or gift of a placement closes when the plot
carries it to another owner. Buy offers hold the price until filled, cancelled or expired. A
take names an offer. It takes a machine of the requested design for a buy
offer. Both parties need a plot at the site for a machine trade. Buying a plot
also works for a buyer with available funds and no plot there. Each plot
you own allows 16 open postings and eight active grid links at its site.
When you lose a plot, any commitments above the new limit close, newest
first. Grid redemption uses a link slot. A trade records `seq`, `time`, `buyer_id`,
`seller_id`, `price_J`, `recommended_J`, `thing_ids` and the plot, if sold.

Offers, rentals, loan pledges and holdings show observed sale prices beside
make-energy. For a design at the same site, `last_trade_J` is the latest
qualifying sale at any age, and `median_trade_J_10_sols` and
`trades_10_sols` use the rolling ten sols up to the read. Only individual
sales of that design qualify. The median can include a half joule. A
plot shows its own sales. When the literal latest price differs from
`last_trade_J`, `latest_trade_J` shows it, including a round trip.
Prices with no qualifying sales
are `null`, and an empty window has count zero. These figures do not
affect prices, credit or eligibility.

Tape rows show `round_trip` and `pair_trades_10_sols`. When a thing or
plot returns to an owner within ten sols of that owner's last transfer
away, all sales along that return path are marked and excluded from
observed prices. A gift or foreclosure can close the path. A plot sale
is marked if it conveys any returning thing. Temporary control during
a rental does not count. The pair count includes sales in both directions
at the same site, including the row itself, over the ten sols ending at
that sale. It counts marked sales too. Existing sales and accepted
gifts are included where recorded. Older sales without a recoverable
design remain on the tape. Older foreclosure entries lack a durable
asset reference.

Rental rows include `lessor_id`, `renter_id` and `returns_at` for an active
term. A take holds the agreed number of sols and the deposit. A return pays
for elapsed time in millijoules. The lessor receives the deposit if a
machine returns away from the lessor's plots, or if a rented bank returns
with at least 1 MJ of the renter's energy still in it. That energy remains the renter's
title even if the deposit is forfeited. The renter controls the asset until
return. Bank moves use offsetting title entries in millijoules.

Loan rows include `borrower_id`, `lender_id` and `due`. Repaying releases the
pledge. At the deadline the lender takes unpaid collateral. A foreclosed
bank leaves the borrower any title needed to fund their existing commitments.
A plot listed for sale, given as an open gift, or pledged blocks a gift,
rental or pledge of a placement on it. The check also applies when accepting
an earlier placement gift. A `plot_promised` refusal identifies the plot,
posting kind and ID. Foreclosure leaves independently promised machines
with their owner.

A thing held for `invalid_design` can change hands in a sale, gift, or
foreclosure. Holdings show its stopped status and flag a held bank as
`frozen_bank`. A frozen bank keeps its stored energy on transfer. Held
things are unavailable for socket use, delivery, new rentals, and fabrication.
Existing rentals still return on their agreed terms. If a held bank changes
owners before recovery, any correction to the energy conveyed is recorded
as a `bank_recovery` row, or as a `rent_bank` row for the rental's title
offset.
Existing delivery orders retain their hold until cancellation or expiry.

A socket row gives the bank, its owner and the price per joule sent. A
granted charge keeps the price it was quoted. A creditor redeems title over
the grid.

Delivery orders ask for `dust`, `regolith` or `any` at a deployed hopper
placement. A bin can have multiple open orders. The buyer holds the full price,
rounded up to the millijoule. Each delivery pays the increase in the rounded
cumulative price, so splitting a load keeps the total price the same.
Filling, cancelling or expiring the order releases any remaining hold.
The order reports `remaining_m3`, `held_J` and `recommended_J_per_m3`.
The recommendation is the site's volume-weighted delivered cost for the
requested material, or null before its first delivery. Mixed soil carries
the same average cost per cubic metre for both materials in the load.

Take an order by naming a machine you own. This starts a `transfer` command
to the bin with that order ID. A program can pass `order` on `transfer`
to select an offer, or omit it to use the first matching order. Payment
follows the volume that arrives. Each receipt lists the
buyer, hauler, soil volumes `[dust, regolith]`, price paid in `price_J`,
unit price and embodied cost per cubic metre in `cost_J_per_m3`.

Grid power offers appear in `orders` as `energy` (buy) and `energy_sell`
(sell). Use a deployed battery bank for either end, a fabricator for `into`,
or `source: "surplus"` to sell generation your equipment could not use. A
bank buy's `J` is the quantity to deliver after loss. All power prices
are millijoules of title per joule sent. Whether the buyer posts or takes,
power into a bank at up to 900 mJ per joule sent needs no funds at the default
efficiency. Above 900 the buyer holds the excess. A fabricator buy holds the
full price. Payments use cumulative invoices in millijoules, with the
bank-funded part limited to the physical energy delivered. A rounding
remainder can stay reserved against the next installment of the invoice.

Power offers expire within seven sols and are capped at 100 GJ. An omitted
sell quantity uses that cap. Several takers can link to a single offer
and are served in link creation order. Each link is at least 1 MJ or the
remaining quantity, whichever is smaller. The result of taking a power
offer provides `link_id`; the `links` array has its details. Cancel using
this ID to end only that link. Redemption returns a one-element `links` array.
A link that moves nothing on three rounds with an available posting end
closes and releases its hold. A builder's fabricator accepts
power for an active build. Each owner's local draw has priority. The grid
is confined to one site. The exhibit, public reactors and machines are
outside it.

A bank buy offer also accepts delivery by a machine. Pass its ID as
`thing` to take the order, or program `discharge` with the bank as `to`
and the offer ID as `order`. Set `to_fraction` to keep enough charge to leave
the plot. Without it, a discharge can run down to the 5% sleep floor. A linked wire and visiting machines share
the order's remaining quantity, hold and bank port. When a wire seller cancels its
link to a buy order, the buy order stays open for other deliveries.

A thing can carry several power and soil orders alongside a sale, gift,
rental or pledge. Its promises to transfer ownership remain exclusive.
Taking a link or redeeming title starts flow at the next scheduled grid
round. Cancelling a link before it moves power releases the hold without a
ledger row or receipt. Cancelling a flowing link or changing an endpoint's
owner settles elapsed time for the affected links. Other links retain
their schedule.
Only scheduled rounds count toward the idle limit. Sockets, orders and outbound listings close when their owner changes.
Links to the old endpoint end. A different owner's buy offer stays open
when its wire seller loses the source bank. Outbound power competes for
the bank's port and whatever the bank can give above its commitments.
Wire transfers and machine deliveries both settle as `delivery` ledger
rows. Grid transfers affect balances and holds each round. A link combines
its payments in one ledger row and receipt at least hourly while flowing,
and settles at a sol boundary or when it fills or closes. Receipts show
`kind` (`grid` or `energy`), `given_mJ`, `delivered_mJ`, the price
and the order ID. A grid receipt groups `legs` rounds beginning at `from`.
For a power buy, `order_progress` records the whole order after the last
installment in the receipt, including energy sent, energy kept, and payment
in millijoules.
Audited receipts older than ten sols roll up into per-sol totals. The
ledger keeps the original payments.

To redeem title, give the debtor's bank as `source` and your bank or
fabricator as `into` to `POST /api/redeem`. The link moves at least 1 MJ
unless taking all title owed and settles at one joule of title per joule sent.
Starting a redemption needs one free link slot. Repeating a request for the same bank and destination adds to the open
redemption. A redemption closes if a round moves nothing; the closing is
recorded with its reason (table `econ_grid_closed`, shown as
`grid_links_closed` in the site books). The reply to `redeem` carries
`warnings` for immediate blockers (such as a full bank, an idle fabricator, or
an empty source bank) and notes the standing fabricator-sharing rule
(`into_port_shared`: a fabricator takes grid power only after its owner's own
supply, even when its port has room); check `grid_links_closed` in the site
books for the actual outcome. The creditor can
cancel the link. Its receipts show `par: true`.

Set `ADF_GRID=off` and restart to settle and close existing power offers and
links and refuse new ones with `grid_off`. Priced sockets remain available.

MCP uses `market_list({site,book,after?,commodity?,owner?})` for these books. Orders
and deliveries default to `commodity:"all"`.
`market_post` takes the fields above with `kind` set to `sell`, `buy`,
`rent`, `loan`, `delivery`, `energy` or `energy_sell` in place of `side` or the
route name. `market_take({id,thing?,sols?,source?,into?,J?,to_fraction?})` and
`market_close({id,action})` take or close a record. Actions are `cancel`,
`return` and `repay`. `redeem({site,source,into,J})` pulls title owed over the grid. `socket_set({bank,price})` posts or closes a socket.

Other market refusals include 404 `design_not_found`, 409 `wrong_design`,
`sell_with_plot`, `not_a_bank`, `not_a_bin`, `offer_expired`, `offer_limit`,
`contract_active`, `bad_contract_action`, `insufficient_balance`,
`not_grid_endpoint`, `no_generation`, `nothing_owed`, `redemption_active`,
`placement_promised`, `plot_promised` and `grid_off`. A quantity below the
minimum returns 400 `link_too_small` or `redemption_too_small`. Market, pay,
give and gift refusals name `field` and `reason`. `not_a_bin` says what the
thing is (a bin is a deployed placement with a hopper). `nothing_owed` says
that title is netted across the whole site, with `detail: { caller_title_J,
debtor_title_J, owed_J, requested_J }`.
503 `market_unavailable` means the server cannot schedule deadlines.

## Live updates
    POST /api/events/ticket (auth)  -> { ticket, expires_at }
    GET  /api/events?ticket=<ticket>  server-sent events
        event: design    data: { id, name }         a design of yours was saved (e.g. by your agent)
        event: manifest  data: { ship, version }    a ship's cargo, mode or destination changed

EventSource cannot send headers, and a token in a URL ends up in logs. So the
browser first trades its bearer token for a ticket (`adft_…`), which opens one
stream, once, within 60 seconds, and is useless after. Reconnecting needs a new
ticket. Clients that can send headers may call `GET /api/events` with the
`Authorization` header instead. `?token=` is no longer accepted (401). Tickets
are kept in memory, up to 10 per account. Revoking a session, or rotating or
revoking an agent key, closes its streams and invalidates its tickets.
Changing a password closes all streams and invalidates all tickets for the account.

Machine poses come over a WebSocket, `/ws/v3/poses/<site>`. With `?marks=1` bare
numbers arrive between the frames: send each one straight back, or the stream stops.

## MCP
    POST /mcp/<agent key>   streamable HTTP transport with the key in the link.
    POST /mcp               same transport with a bearer token, or public tools without one.
    Tools: guide, catalog, design_validate, design_save, design_get, design_list,
           design_preview, design_publish, design_unpublish, design_delete, ships_list,
           manifest_get, manifest_set_mode, manifest_add, manifest_remove, site_choose,
           world_status. With the world on: its reading tools (Stage B world) and the
           economy's (Economy reads), which need no key.
    MCP has no tool that signs in, changes a password, or manages sessions or keys.
    design_save returns the stats, a viewer URL and preview images, so an
    agent can look at what it built and iterate.

Give the agent the link `<PUBLIC_URL>/mcp/<agent key>`. Anyone holding it
acts as the player in the game. Account management still needs a browser
credential. The link uses its own key and ignores the Authorization header.
It has the same tools, limits, read budget and presence as sending that key
in `Authorization: Bearer <agent key>` to `/mcp`. Session tokens and legacy
keys still work in the header on `/mcp`.

The path must hold `adfk_` followed by 43 base64url characters. Other paths
under `/mcp/`, including ones with a session token, ticket or legacy key,
answer 404. A POST with an unknown, revoked or rotated key, or a suspended
account's key, answers 401 `auth_required`, including initialize and
tools/list. Methods other than POST on a well-formed link answer 405. Link
responses send `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.

`/mcp/` with nothing after the slash is the plain address, as before. An
agent key anywhere else in an address (`//mcp/<key>`, the OAuth discovery
paths an MCP client derives from its link, a query string) answers 404 before
any route runs, so nothing prints or echoes it.

**The link and logs.** The game server never logs the link: the key is taken
out of the address before Express sees the request, and no error body carries
it. The tunnels in front of the server are another matter, and today the key
is NOT fully out of the host's logs:

- `cloudflared` writes the full address of a request that fails or is
  cancelled on its way (`ERR Request failed ... dest=https://...`) to the
  journal of the `adfuturum-tunnel` unit. This is seen for long streams and
  for short requests alike (`/api/presence`, snapshots), so an MCP POST that
  a client gives up on, for example while `design_save` waits for pictures,
  lands there with its link. That journal is readable by `admin`, root and
  the members of the `adm` and `systemd-journal` groups.
- `LogFilterPatterns=` cannot fix this: systemd applies it to system
  services only, and the tunnel is a per-user unit. When the tunnel is made
  permanent (the owner's step; the transient unit must not be stopped), start
  `cloudflared` so that its output passes a filter that redacts the key and
  the unit still fails when `cloudflared` does (`pipefail`; a plain pipe
  would report the filter's success and `Restart=on-failure` would never
  fire):

      ExecStart=/bin/bash -o pipefail -c '/usr/local/bin/cloudflared --no-autoupdate tunnel run 2>&1 | sed -u -E "s#adfk_[A-Za-z0-9_-]+#adfk_REDACTED#g"'

  or run it with `--loglevel fatal` if its warnings are not wanted. Lines
  already in the journal stay there until it rotates.
- `adfuturum-ngrok` also forwards to the game, and its local inspector
  (127.0.0.1:4040) keeps the address and the headers of recent requests
  through it. That exposes a key sent in the header just the same. Remove
  that tunnel, or start it with `--inspect=false`.
- The tunnel unit holds its token in `Environment=`: `systemctl --user cat`
  and `show` print it. Do not paste their output anywhere.

A key that has been seen in a log, a screenshot or a chat is revoked or
rotated from the account view; its link dies with it.

A save never fails and never loses its pictures because of a render limit.
`design_save` answers with the iso and side PNGs when they are drawn within
six seconds (they take about a third of a second when nobody else is asking), and always with `preview_urls: { iso, side }` (fetch them
with the same key) and `previews: { iso, side }`, each `included`,
`rendering`, `not_queued` or `unavailable`. A picture still being drawn is
named in the text; `design_preview` returns it, or the tool error
`preview_rendering` with `retry_after_s` if it is still not drawn after
twelve seconds. A picture that is not in the queue (the agent asked for
more than eight at once, or its line was taken or could not be had) is `not_queued` in the save
and the tool error `preview_not_queued` from `design_preview`: calling
`design_preview` again queues it.

Tool refusals inside MCP have `isError: true`, in one shape for every tool.
The first line is `code: field: reason`, then `: retry after N s` when the
server knows the wait, then what to do
(`unknown_design_field: parts[3].id. Remove that field: ...`,
`rate_limit: retry after 12 s. ...`); a second line holds `{ detail, failures }`
as JSON when there are any. `structuredContent` carries the same as
`{ error, field?, reason?, detail?, failures?, retry_after_s? }`.
`retry_after_s` is there only when the server knows the wait: `rate_limit`,
`read_budget`, `throttled`, `overloaded`, `preview_rendering`,
`preview_not_queued`. A `read_budget` wait is at most 3,600 s, which means a
bucket that does not refill. A wrong, unknown or wrongly typed argument is
`bad_input` with `field` set to its path. Replies that are not refusals are
JSON text with no `structuredContent` copy; `design_save` keeps its
`structuredContent`. That includes the
limits met before any tool runs (the count of calls a minute, the read
budget): the POST answers 200 with a tool error for each `tools/call` in it,
and a JSON-RPC error (`-32000`, the code as `message`, `data.retry_after_s`)
for any other request, with `Retry-After`. One POST may carry at most 8
JSON-RPC messages (400, JSON-RPC `-32600` `batch_too_large`), and each
message counts against the 90 calls a minute of the caller's account, or for
a caller with no key the 180 of its address. More than 300 POSTs a minute
from an account, or 600 from an address with no key, are refused before
their bodies are read (HTTP 429 `rate_limit`). A signed-in caller is counted
by account only: other accounts at its address do not spend its counts or
its read budget. Everything from one address, signed in or not, also counts
against a backstop of eight accounts' worth (never less than the address
number), which only a flood meets. A signed-in caller's POST that calls no
tool (`initialize`, `tools/list`, `ping`) is never refused `read_budget`;
it can be refused `overloaded` when the server's own budget is spent.

A write is never refused because readers are busy. A POST from a signed-in
caller that calls a tool which changes something (`design_save`,
`design_publish`, `design_unpublish`, `design_delete`, the manifest tools,
`site_choose`, and in open mode the parcel, command, program and economy write tools)
is let in whatever the read budget says; the write is bounded by its own
count a minute (`write` and `worldWrite`: 60 an account, with the address
backstop beside it). A
reading tool beside it in the same POST is asked of the read budget alone and
answers `read_budget` if that is spent. A POST with no write in it, or with
no key, is a read and is refused whole when the budget is spent, as above.

The guide and the tool descriptions state the rules a design must meet: only
the documented fields at every level, the name rule, 192 KiB, and the quotas.
`design_list` with `owner: "me"` and `design_delete` answer with
`quota: { designs, designs_max, bytes, bytes_max }`. `design_delete` frees a
place in the quota; ships that carry the design keep their cargo.

`manifest_get({ ship? })`, `manifest_set_mode({ mode, ship? })`,
`manifest_add({ design_id, count?, slot?, ship? })`,
`manifest_remove({ design_id, count?, slot?, ship? })` and
`site_choose({ site, ship? })` use the same rules as the HTTP routes; `ship` is
1, 2 or 3 and defaults to 1. `ships_list()` returns `{ ships, cooldown }` as in
`GET /api/ships`. `ships_launch()` launches all loaded ships in the active salvo
immediately, as in `POST /api/ships/launch`. Add defaults to one copy. Remove defaults to all copies in the selector.
The older absolute `qty` form remains available on `manifest_add`.
Load failures have `isError: true` with `{ error, field, reason, detail,
failures }` in `structuredContent`, as in the manifest routes. The MCP guide includes the loading workflow.

## Error codes

| Status | `error` values |
| --- | --- |
| 400 | `Invalid request`, `Expected JSON body` (MCP POST with no body) |
| 400 | `bad_input`, `bad_name`, `short_password`, `bad_return`, `bad_code`, `unknown_design_field`, `bad_design_field`, `bad_design_name`, `nothing_to_launch` |
| 400 | `Invalid site`, `Invalid design id`, `Invalid ship`, `Invalid cooldown_days`, `Invalid transit_seconds`, `No launch config fields provided` |
| 400 | `Invalid owner`, `Invalid published filter`, `Invalid limit`, `Invalid offset`, `Invalid view`, `Invalid width`, `Invalid height` |
| 400 | `Invalid manifest mode`, `Invalid quantity`, `Invalid slot`, `Slots require pallet mode` |
| 400 | `Design JSON is too deeply nested`, `Design numbers must be finite`, `Design JSON is too large`, or the first design validation message from `stats.errors` |
| 401 | `auth_required` (no token, unknown, expired or revoked), `bad_credentials` |
| 403 | `agent_key` (an agent key on an account route), `Design belongs to another player`, `design_hidden`, `publish_held` (a moderator has hidden one of the caller's designs) |
| 404 | `no_ship`, `no_session`, `no_key`, `not_linked`, `no_provider`, `provider_off`, `no_account`, `economy_off`, `Design not found`, `Endpoint not found` |
| 409 | `name_taken`, `name_reserved`, `design_quota`, `design_superseded`, `design_deleted`, `key_limit`, `identity_taken`, `provider_linked`, `last_sign_in`, `conflict`, `Design id collision` |
| 409 | `unload_first`, `window_closed`, `ship_in_transit`, `launch_cooldown`, `piece_limit`, `mass`, `height`, `footprint`, `packing_budget`, `folding_required`, `invalid_design`, `plot_full`, `ship_landed` |
| 410 | `use_signup` (`POST /api/session`, the old callsign sign-up, is gone) |
| 413 | `design_too_large` (over 192 KiB), `Request body too large` |
| 429 | `rate_limit`, `signup_full`, `locked`, `Rate limit reached`, `read_budget`, `storage_rate`, `too_many_streams`, `Too many event streams` (with `Retry-After`) |
| 503 | `busy` (too many password checks or event tickets at once), `overloaded` (the server's read budget and the caller's floor are spent, or a read ceiling is full and the caller has had its kept share of it; `Retry-After: 1`), `streams_full` |
| 507 | `storage_full` (the save would grow the design store past its ceiling, or the data disk is under its floor: nothing the caller can fix) |

Over MCP the same codes arrive as tool errors, with `preview_rendering`, `preview_not_queued`, `preview_unavailable` and `batch_too_large` besides (see MCP). The sentences above arrive as codes with the argument they concern: `Design not found` as `design_not_found`, `Design belongs to another player` as `not_owner`, a design's geometry error from `design_save` or `design_validate` as `invalid_design`, the `Invalid ...` sentences as `bad_input`. A planning refusal is `throttled` (it used to arrive as `rate_limit`), with `retry_after_s` and `detail.until_ms`.

## Limits: fair before tight

Whatever all callers share is shared out, so that no one account and no one
address group can use it up for the rest; and when a shared pool does run out,
what is cheap goes on answering (lists and reads from the database, cached
pictures, snapshots).

**Address groups.** A caller's address is one IPv4 address, or an IPv6 /64
and its /48. A /64 is one subscriber's network. A /48 is what a tunnel broker
or a hosting firm hands one customer, and holds 65,536 /64s: every pool for
the whole site is counted per IPv4 address or per IPv6 /48, so one prefix is
one caller there. (Before this release the wider group was a /56, and one /48
was 256 callers.) The counts a minute that are not pools (`write`, `mcp`,
`worldRead` and the like) are per account for a signed-in caller, so players
behind one carrier address or agents on one cloud host do not spend each
other's calls, and per IPv4 address or /64 for a caller with no key.
Everything from one address, signed in or not, also counts against a
backstop: eight accounts' worth, and never less than the address number. Only
a flood from one address meets it, however many accounts it holds. Ground
tile pages and machine snapshots stay counted per address whoever asks.

| Pool for the whole site | One group's share | When it runs out |
| --- | --- | --- |
| Read budget, 250 ms of the server's thread a second, floors included | 50 ms a second (a fifth), per IPv4 address or IPv6 /48; inside a /48, each /64 keeps a floor (5 ms a second at most, 40 between them) | The floors: up to 200 of the 250 ms, shared in turn by the groups that ask (10 ms a second each at most, so twenty groups have it whole): cheap reads go on; 503 `overloaded` only for a caller past its turn |
| Read ceilings a second, per kind of engine read | A quarter of the kind's ceiling; a twentieth is kept for each group whatever the others take | 503 `overloaded` for that kind until the next second, only for a caller past its twentieth; reads from the database have no ceiling |
| Sign-up, 1,000 accounts an hour | First 5 from the total; then up to 300 on a quiet hour, 50 on a busy one | `signup_full` for groups past their share; a group that has made none still gets its 5 |
| Password work, 4 at once and 64 waiting | 8 | 429 `rate_limit`, `Retry-After: 1`, for that group; 503 `busy` if 68 are in hand |
| Regional streams, 256 a site and 384 in all | 2 per IPv4 address or /64, 6 per /48 | 503 `streams_full`; the client polls the machine snapshot |
| Account streams, 1,024 | 5 an account, 16 a group | 503 `streams_full`; the client retries |
| Renders, two at a time | One turn for each address group in each round, shared in turn by its accounts | A picture answers 202 `rendering` and then appears, or 202 `not_queued` if it is not in the queue (ask again) |
| Design store, 1 GiB (768 MiB for accounts under a week old) | 4 MiB an account (512 KiB in its first day); 32 MiB of net growth a day per group | 507 `storage_full` for saves that grow the store; replacing, deleting and everything else go on |
| Data disk, floor of 50 GiB free | | 507 `storage_full` for saves and sign-up |

### Limits on sign-up and sign-in

- Sign-up attempts: 30 a minute and 300 an hour per IPv4 address, IPv6 /64
  and IPv6 /48, plus five a minute per callsign (429 `rate_limit`).
- Sign-up places: 1,000 accounts an hour for the site, password and provider
  sign-ups together, counted when an account is made and never before. A
  callsign in use or reserved, a short password, a full disk and a full hour
  are all refused before any password is hashed; an attempt that fails after
  that (the password queue is full, the name was taken meanwhile) gives its
  place back. So refused attempts cost the next visitor nothing.
  Every group's first 5 accounts of the hour come out of the 1,000 alone: a
  group that has made none is refused only when the whole hour is spent. Past
  its first 5 a group draws on a regular pool of 600 (the other 400 are what
  keeps first arrivals served: 80 groups' worth). While less than half of the
  regular pool is used a group may make up to 300 accounts an hour, which is
  what one address could make before this release, so a carrier address is
  as well off as it was; once half is used, only 50, so on a busy hour no
  group holds more than a twentieth. One IPv6 /48 is one group: where it
  closed sign-up for everyone in 1.4 s, it now makes its own 300 on a quiet
  hour and nobody else is refused. To close the hour takes about 90 groups
  (one for 300, seven for 45 more each, 80 for the first fives). `signup_full`
  is 429 with `Retry-After` to the top of the hour.
- Password work (sign-up, sign-in, changing a password) runs four at a time
  with 64 waiting, for the whole server. One address group may have 8 in
  hand; a ninth at the same moment is 429 `rate_limit` with `Retry-After: 1`.
  (Before this release sign-up allowed one at a time per group, so seven of
  eight phones behind one carrier address were told to wait; sign-in had no
  such bound, so one address could fill the queue and leave everyone `busy`.)
- Sign-in: 60 a minute and 1,200 an hour per address, /64 and /48.
- Password guessing: per callsign and address, 5 free failures, then a wait of
  1 s that doubles with each failure up to 15 minutes (429 `locked` with
  `Retry-After`). Per callsign from all addresses, past 50 failures in 15
  minutes the name is throttled to one try every 2 s. Addresses with no
  failures for that name share a separate try every 2 s when they retry
  after a 429. Addresses that have signed in before skip the per-name throttle.
  Existing sessions, agent keys and provider
  sign-in are never affected, so a lockout cannot shut a player out for good.
  Unknown callsigns get the same treatment as real ones. The same rules guard
  the current password in `/api/auth/password`.
- Account routes: 30 a minute per account (60 per address for a caller with
  no account). Event tickets: the same.
- Pending OAuth states and handoff codes each keep at most 10,000 entries
  globally and 20 per IPv4 address, IPv6 /64 and IPv6 /48. New entries evict
  the oldest entry at the cap. Each entry expires after 10 minutes.
- When a limit table holds 100,000 addresses, new addresses share one overflow
  budget 50 times the normal one instead of being refused outright. Lockout
  and limit state is in memory and resets on restart.

### Limits on public reads

Reads that cost the server work share one budget, counted in milliseconds of
the server's own thread, whether they come over HTTP or MCP: the world reads
(snapshots, changes, tiles, scans, things, land, machine reads, stream
connects and deferred catch-up pages), the economy reads (energy by sol,
recharges, balances, ledger and gifts), design list/detail/validation,
manifest reads, the look-up behind a picture, their MCP tools, the placements
route, and building the MCP server. A read is charged what it took and
nothing else: there is no flat fee, and reads from the database (design
lists and details, validation, manifests, placements) are not counted a
minute at all. A list or a design costs tens of microseconds, so a cold
Factory visit (seven reads) costs under a millisecond, and a crowd behind one
carrier address browses without meeting a limit: 60 such visits at once from
one address are all answered.

An address group (an IPv4 address or an IPv6 /48) has 50 ms a second with
500 ms in hand; all readers together have 250 ms a second with 1,000 ms in
hand. A signed-in caller reads from a bucket of its account's own, the size
of an address group's, instead of its group's, which is left to the group's
callers with no key. Every read from a group, signed in or not, also draws on
the group's backstop of 125 ms a second with 1,250 ms in hand (two and a half
accounts at their whole rate), so many accounts at one address take no more
than a flood's worth. The server's floors, the /64 floors inside a /48 and
the ceilings a second stay counted per address group, so making accounts
gains no larger share of those. A `read_budget` refusal says the wait of the
bucket that is empty, at most 3,600 s. A read starts while both have time left, so a caller overdraws by one
read at most. An exhausted group budget gives 429 `read_budget` with
`Retry-After`. One group's rate is a fifth of the server's, so one caller
cannot empty the server's budget, whatever it sends and however many /64s it
sends it from. When several callers together have emptied it, a caller who
has asked for little is still answered, from a floor. The floors are not
extra: they draw on the same 250 ms a second, ahead of everything else, and
are taken in turn. The groups that ask in the same second share 200 ms a
second equally, none more than 10 ms a second (so up to twenty groups each
have the whole 10, which is what a busy carrier address reads; three hundred
have two thirds of a millisecond each), and each holds two seconds of its
share in hand, and 4 ms at least while the bucket is not far below zero: a
visit's worth of lists and designs (a list of a hundred designs costs half a
millisecond). Only a caller who has spent its turn gets 503 `overloaded`.
The count of groups is remembered, a fifth less each second, so a crowd
that stands down for a moment and comes back together is still a crowd.
The equal share is what a group is sure of. While the server's bucket is no
more than an eighth of a second below zero the floors are not taking all
they could, and a group may take more, up to its 10 ms a second with 100 ms
in hand (what every group had before this release): twenty players behind
one carrier address are not held to a thirtieth because thirty other
addresses each read a little. After a flood has taken the bucket further
down than that, it comes back at 50 ms a second, and until it has, a busy
carrier address has its equal share and no more.
So the 250 ms a second is the most all public readers take, however many
groups there are: measured with 100 and with 300 addresses validating as
fast as they are answered, about 280 ms a second over 40 seconds (the 250,
and the second in hand at the start), where the floors were once 10 ms a
second for every group and 100 addresses took 881. The floors may take the
server's bucket two seconds below zero and no further, so reads off the
floors are back within eight seconds of a flood ending. That bound is hard, and it is the
one thing that can refuse a caller inside its turn. A read is charged when
it is done, so every group in a flood gets its first reads whatever they
cost, and groups that arrive while few are asking start with a larger
share: measured, three hundred addresses starting together took the bucket
1.15 s below zero before it turned. Three thousand starting together are
more than the two seconds, and for a few seconds after such a start the
floors are first come, first served. A flood from
tens of thousands of fresh groups (an IPv6 /32) keeps the bucket at its
bound for as long as new groups keep coming.

Inside an IPv6 /48 the same is done one level down, because a /48 may be one
customer or a carrier's thousands of phones. When one /64 has spent the
/48's 50 ms a second, each /64 still has a floor in it: 5 ms a second at
most, 40 ms a second for all the /64s between them, taken in turn, and the
/48's bucket may go half a second below zero for them. One subscriber
looping reads no longer shuts its neighbours out (they got 429 for as long as
it ran), and a /48 with any number of /64s still takes 50 ms a second and no
more. Behind one IPv4 address callers cannot be told apart: the address has
its budget, as before.

Each kind of engine read also has a ceiling a second for the whole server
(docs/WORLD.md, Costs). A read is counted against it only once the caller's
own budget has let it in, so refused reads use up nobody's ceiling, and one
group may take a quarter of a kind's ceiling in a second (429 `read_budget`,
`Retry-After: 1`, past that). A ceiling that others have filled refuses
(503 `overloaded`) only a caller that has had a twentieth of it in that
second: every group keeps that much whatever the rest take (5 ground pages,
2 scans, 3 lists of things or changes, 10 machine reads a second), so four
groups taking a quarter each no longer shut a kind for everyone. The cost of
these reads for any number of groups is bounded by the budget in
milliseconds, which is asked first. Design reads, validation and manifests
have no ceiling: the budget bounds them. The counts a minute that remain are
`worldRead` (120 per account, or per address for a caller with no key:
regional snapshots, scans, nearby things, land, changes, machine reads,
stream connects and economy reads), `tiles` (300 per address: ground pages,
which used to share the 120 and use them up, a region being up to 24 pages),
`machineSnapshot` (1,200 per address) and `mcp` (90 per account, or 180 per
address with no key, per JSON-RPC message). Budgets are in memory and reset on restart.

Both world modes cap regional streams at two per IPv4 address or IPv6 /64
and six per IPv6 /48 across both sites, 256 per site and 384 total. Stream limits answer 429
`too_many_streams` or 503 `streams_full`. A refused or lost stream triggers
a machine-only snapshot poll every 5–6 seconds. Clients snap the centre to
the 128 m grid for the kilometre view, open a stream only once the camera
rests, and retry a refused stream after 60–75 seconds, doubling to five
minutes at most. The snapshot has a one-second public cache, an ETag, and a shared
gzip response. Machine-only snapshot reads allow 1,200 requests per minute
per address group and also use the shared read budget. On a Jezero region
with 17 machines, a cold snapshot took 1.3 ms median on the Node thread
and delivered 2.1 kB gzipped. Cache hits were below the 1 ms CPU timer's
resolution. One stream opened in 1 ms and delivered 5.6 kB in eight writes
over 30 seconds. At that cadence and 1 ms per write, 384 followers cost
about 100 ms of Node time a second in socket writes. Account event streams
have a separate ceiling of 1,024, with 5 for an account and 16 for an address
group. The scheduler logs a job kind,
site and duration for steps over 20 ms, once per kind and site per 10
seconds, with a count of suppressed logs in the next entry.

### Limits on storage

Per-account quotas bound one account; three more bound the whole.

- **The design store.** The bytes of all stored designs with their stats may
  not pass 1 GiB (`ADF_DESIGN_STORE_MB`, in megabytes). A save that would grow
  the store past it is rolled back and answers 507 `storage_full`. The bound
  is on growth and is asked inside the save, when what it adds is known: at
  the ceiling, and over it if the owner lowers it, saving the same design
  again, replacing a design by one of the same size or smaller, deleting and
  every read go on. The database is
  copied whole by every hourly backup (72 are kept), so each gigabyte here is
  paid 72 times over there: raise the ceiling with that in mind.
- **Room kept for older accounts.** An account made less than a week ago may
  grow the store to three quarters of the ceiling only (768 MiB); the last
  quarter is for accounts older than that (and those from before accounts had
  dates). 32 address groups can fill 1 GiB between them in a day; with this
  rule what a flood of new accounts fills is the 768 MiB, and the players who
  were here before it still save. Newcomers are refused from then on until
  the owner raises the ceiling or removes designs, and an attacker who makes
  its accounts a week ahead is an older account like any other: the rule buys
  the week and the log line, not more.
- **The data disk.** Under 50 GiB free, or under 5% of the disk if that is
  less (`ADF_DISK_FLOOR_MB` sets it outright), design saves and sign-up
  answer 507 `storage_full`. The disk is the host's, shared with everything
  else on it. Free space is asked of the filesystem at most every five
  seconds. Play, reading and the engine go on.
- **A group's day.** One address group (an IPv4 address or an IPv6 /48) may
  grow the store by 32 MiB a UTC day, 3% of it, however many accounts it
  makes: past that, a save that grows the store answers 429 `storage_rate`
  with `Retry-After`, and one that adds nothing still passes. The day counts
  net bytes. What a delete, a replacement or the unloading of a deleted
  design frees is given back, to the group that was counted for those bytes
  when they came in (the server remembers that for the newest 100,000
  designs), from whatever address they are freed; freed bytes that came in on
  an earlier day leave the group in credit for the day. So saving and deleting
  in a loop spends nothing, and the only way to use up a group's day is to
  keep 32 MiB more stored at its end than at its start, which an account's
  own quota bounds (4 MiB, 512 KiB in its first day). Kept in memory: a
  restart forgets the day so far.
- **An account's first day.** 50 designs and 512 KiB, then 200 and 4 MiB.

The server writes one line to its log, at most once an hour for each, while
designs hold 80% of what new accounts may fill (614 MiB) or free space is
under twice the floor:
`storage: designs hold 620 MiB of 1024 MiB allowed (ADF_DESIGN_STORE_MB); accounts under a week old stop at 768 MiB`,
`storage: 96000 MiB free on the data disk; saves and sign-up stop under 51200 MiB (ADF_DISK_FLOOR_MB)`.
`GET /api/admin/stats` reports the same figures as `storage`, and refusals as
`refused.storage_full`, `refused.storage_rate`, `refused.design_quota` and
`refused.signup_full`.

## Owner counters

    GET /api/admin/stats?hours=48   Authorization: Bearer <ADF_ADMIN_KEY>
    -> { since, now,
         hours: [{ hour, accounts: { <via>: n }, ships: { "<via>:<number>": n } }],
         totals: { accounts, ships, identities, claimed_legacy },
         refused: { <limit kind>: n }, lockout: { locks, tracked_pairs, tracked_names },
         storage: { design_bytes, design_bytes_max, design_bytes_max_new_accounts, disk_free_bytes, disk_floor_bytes, group_day_bytes_max },
         reads: { reads, charged_ms, refused_group, refused_server, refused_share, floor_reads, subnet_reads, worst_ms, server_ms, groups },
         previews: { rendered, failed, dropped, evicted, refused, longest_wait_ms, queued, rendering, lines, groups },
         caller: { address, group } }

`via` is how the account or ship was made: `password`, `x`, `github`,
`google`, or `legacy` (from before accounts; the migration adds no hourly
rows). Hours are newest first, 1-2000 of them. `refused` and `lockout` count
since the process started. `caller` is the asker itself as the server sees
it: `address` is the address this request came from (through the proxy, if
one is trusted: see Client address) and `group` the address group every
shared limit counts it in (the IPv4 address, or the IPv6 /48). Asked through
the public address it shows whether visitors' own addresses reach the server
(Deploy, step 8). These routes require `Authorization: Bearer <ADF_ADMIN_KEY>` and return
404 when the key has not been configured.

    POST  /api/admin/designs/:id/hide
    POST  /api/admin/designs/:id/unhide
    POST  /api/admin/accounts/:id/suspend
    POST  /api/admin/accounts/:id/restore
    GET   /api/admin/launch-config
          -> { cooldown_days, transit_seconds }
    PATCH /api/admin/launch-config { cooldown_days?, transit_seconds? }
          -> { cooldown_days, transit_seconds }

`launch-config` is persisted in `world_config`, seeded from
`ADF_LAUNCH_COOLDOWN_DAYS` (default `7`, fractional days allowed) and
`ADF_TRANSIT_SECONDS` (default `300`). Updating `cooldown_days` live takes
effect immediately for existing active cooldowns (`last_launched_at +
cooldown_days * 86400000`).

Each moderation action returns 204 and can be repeated. Hiding affects all
public copies of a design ID, including previews. The owner can still read
it and publishing is disabled while hidden, including after deletion and
resaving the same design. Hiding also holds the owner: whoever had the design
public when it was hidden (or, if nobody did, whoever listed it) cannot
publish anything until it is unhidden (403 `publish_held`). The hold is on
the account, not on the content or the name, so saving the design again with
a byte changed or under another name publishes nothing. What the account had
already published stays public; it can still save drafts and load ships.
Unhiding the design lifts the hold. FOUNDER is never held. The hold does not
follow a person to a new account: for that, suspend, and watch sign-ups.
Hiding applies to what the database serves: a founder design also ships as a
static file under `/content/season0/`, and is removed from there by a release. Suspending blocks password and provider sign-in,
ends sessions and account streams, blocks agent keys and removes the
account's public designs from the gallery and public design reads. Restore
makes the account and its existing keys eligible again. Players sign in
again to get a new browser session.

The MCP transport can also return HTTP 400 with a JSON-RPC error code of
`-32700` (parse error), `-32600` (invalid request), or `-32000` (transport
validation, such as an unsupported protocol version).

## Deploy

**Before.** A pre-deploy database backup is mandatory. Stop the server and
back up `data/adf.db` with any `-wal` and `-shm` files, or run
`sqlite3 data/adf.db ".backup adf-before-accounts.db"`.

**Migration.** It runs by itself at start, in one transaction, and only adds:

- `players` gets `password`, `created_at` and `created_via` (null for old players).
- New tables `sessions`, `agent_keys`, `identities`, `identity_grants`, `ships`
  and `ship_cargo`.
- Every `players.key_hash` is copied to `agent_keys` as a legacy key.
- Every player with a ship gets ship 1 with their site, mode, version and cargo
  copied from `manifest`. Cargo is copied only when ship 1 is made, so a second
  start never copies it again.

Nothing is dropped or rewritten. `players.balance_J`, `players.site`,
`players.manifest_mode`, `players.manifest_version` and the `manifest` table
stay as they were at migration and are no longer read or written: `manifest`
is a frozen copy of the cargo at deploy. (The cargo v2 migration in this same
release rebuilds `manifest` with a `slot` column first.)

**What players see.** Their old key works for the browser and for their agent
exactly as before, with the same designs and the same cargo on ship 1. The
browser asks them once per device to set a password (that claims the callsign).
The option stays under their callsign if they dismiss it. Live
updates need the new ticket (old clients lose live updates until the client is
updated; nothing else breaks). `POST /api/session` answers 410.

**Environment.**

| Variable | Meaning |
| --- | --- |
| `PUBLIC_URL` | The site's public address, e.g. `https://adfuturum.example`. Needed for provider sign-in: redirect URLs are built from it. |
| `ADF_X_CLIENT_ID`, `ADF_X_CLIENT_SECRET` | Turn on sign-in with X |
| `ADF_GITHUB_CLIENT_ID`, `ADF_GITHUB_CLIENT_SECRET` | Turn on sign-in with GitHub |
| `ADF_GOOGLE_CLIENT_ID`, `ADF_GOOGLE_CLIENT_SECRET` | Turn on sign-in with Google |
| `ADF_ADMIN_KEY` | Long random string for stats and moderation. Store it in a private environment file. |
| `ADF_TRUST_PROXY` | Set to `loopback` for one trusted local reverse proxy. Off by default. |
| `ADF_DESIGN_STORE_MB` | Ceiling on the bytes of all stored designs, in megabytes. 1,024 by default (Limits on storage). |
| `ADF_DISK_FLOOR_MB` | Free space on the data disk under which saves and sign-up are refused, in megabytes. By default 51,200 or 5% of the disk, whichever is less; `0` turns it off. |

**Client address.** With `ADF_TRUST_PROXY=loopback`, the server accepts the
rightmost address in `X-Forwarded-For` from its immediate loopback connection.
Enable it for Tailscale Serve or ngrok when that local proxy is the only
path to the game port and it overwrites the header or appends the verified
client address last. If the proxies are chained, the final proxy must put the
verified client address last. If you leave the setting unset, the server uses
the socket peer address and ignores all forwarded address headers.

A provider is on when both of its variables are set; no code change. Register
these redirect (callback) URLs with each provider, with `PUBLIC_URL` in front:

| Provider | Where | Redirect URL | Settings |
| --- | --- | --- | --- |
| X | developer.x.com, project app, User authentication settings | `<PUBLIC_URL>/api/auth/providers/x/callback` | OAuth 2.0 on, type "Web App" (confidential client), scopes `users.read tweet.read` |
| GitHub | github.com/settings/developers, OAuth Apps | `<PUBLIC_URL>/api/auth/providers/github/callback` | Authorization callback URL as shown; no scopes beyond `read:user` |
| Google | console.cloud.google.com, APIs and Services, Credentials, OAuth client ID, type "Web application" | `<PUBLIC_URL>/api/auth/providers/google/callback` | Authorized redirect URI as shown; scope `openid` only; consent screen in production |

The server reads only the provider's stable user id (X `data.id`, GitHub
`id`, Google `sub`) and, for a callsign suggestion, the X or GitHub handle. It
asks for no e-mail address.

**Rollback.** You must restore the pre-deploy backup before starting the old
server. There is no rollback without that restore. The old server exits on
the migrated database with `table players has 11 columns but 6 values were supplied`.
Restoring discards accounts, sessions and cargo changes made since the backup.

### Release: Season 0 bases and founder mode

This release brings the two large founder bases (45 Season 0 designs, about
800 placements a site, 20 ships and some 40 machines), the machine engine in
founder mode (anyone may read; only FOUNDER's machines take orders), the
placements feed with each design listed once, and one read budget for HTTP
and MCP. Rehearsed on a copy of the live database (see below).

**What changes in the database at first start.** Season 0 is seeded again:
45 founder designs (three of the 24 live ones change and are retired: they
stay resolvable by id and leave the list), the sites' placements and links are
replaced from the new layouts, and the engine creates its tables and seeds
1,442 things. Players, accounts, agent keys, sessions, ships, ship cargo, the
frozen `manifest` table and every existing design row are kept as they were.

**Environment** (the `adfuturum` unit; everything else stays as it is):

| Variable | Value |
| --- | --- |
| `ADF_WORLD` | `founder` (was `off`) |
| `ADF_TERRAIN_REBASE` | `reset` for the first start only, then removed. Left set, a later change of the terrain would silently drop the stored ground edits and plans instead of refusing to start. |
| `ADF_ADMIN_KEY` | Optional: a long random string, to read and set FOUNDER's programs (`/api/admin/world/...`). Keep it out of the unit file (an `EnvironmentFile` readable only by `admin`). |
| `NODE_ENV`, `PORT`, `DATA_DIR`, `PUBLIC_URL`, `ADF_TRUST_PROXY` | Unchanged (`production`, `4310`, the live `data/`, `https://adfuturum.space`, `loopback`). |

**Steps.** `LIVE` is the live project folder, `TREE` the release tree,
`B=/home/admin/adf-backups/<date>-pre-bases`.

1. Build the client in the release tree: `cd $TREE && npm run build` (it writes
   `$TREE/dist`, which nothing serves).
2. `systemctl --user stop adfuturum`.
3. Back up, with the server stopped: `mkdir -p $B`;
   `node -e "new (require('node:sqlite').DatabaseSync)('$LIVE/data/adf.db').exec(\"VACUUM INTO '$B/adf.db'\")"`;
   `tar czf $B/source-before.tgz -C $LIVE --exclude=node_modules --exclude=data .`;
   `cp ~/.config/systemd/user/adfuturum.service $B/adfuturum.service.before`.
   Check the copy opens: `node -e "console.log(new (require('node:sqlite').DatabaseSync)('$B/adf.db',{readOnly:true}).prepare('SELECT count(*) n FROM players').get())"`.
4. Copy the code and content: `for d in server shared docs client tools content dist; do rsync -a --delete $TREE/$d/ $LIVE/$d/; done`.
   `content/` must be copied with `--delete`: every design file in
   `content/season0` is seeded as a current founder design.
5. In the unit set `Environment=ADF_WORLD=founder` and add
   `Environment=ADF_TERRAIN_REBASE=reset`; `systemctl --user daemon-reload && systemctl --user start adfuturum`.
6. Check: `journalctl --user -u adfuturum -n 50` shows the listen line and no
   `world terrain mismatch` or `season0:` warning;
   `curl -s localhost:4310/api/sites/jezero/placements -H 'Accept-Encoding: gzip' -o /dev/null -w '%{size_download}\n'`
   is about 12 kB; `curl -s localhost:4310/api/sites/jezero/snapshot` answers;
   `node tools/deploy-smoke.mjs 4310 <outdir>` passes.
7. Remove `ADF_TERRAIN_REBASE` from the unit, `daemon-reload`, restart, and
   check the log again: a clean start, the same machines.

On the rehearsal copy (live `data/adf.db` with its `-wal` and `-shm`, copied
unchanged), the first start (founder, reset) listened in 174 ms and seeded
both sites; the second (founder, no flag) in 211 ms; a third with
`ADF_WORLD=off` in 70 ms, with world routes answering `world_off`. No
warnings or errors; integrity and foreign keys clean; no row of `players`,
`agent_keys`, `ships`, `ship_cargo`, `manifest`, `designs` or `design_stats`
missing or changed; three founder `design_owners` and `seed_designs` rows
retired as intended; the founder lists 45 designs under 45 names.

**Rollback after this release** means restoring the database backup and the
old code together; nothing less:

1. `systemctl --user stop adfuturum`.
2. Restore the code: `tar xzf $B/source-before.tgz -C $LIVE` (and
   `rsync -a --delete` from an unpacked copy for `content/`, so that no new
   design file is left behind), and the unit from `$B/adfuturum.service.before`.
3. Restore the database: move `$LIVE/data/adf.db`, `adf.db-wal` and
   `adf.db-shm` aside (keep them), copy `$B/adf.db` to `$LIVE/data/adf.db`.
4. `daemon-reload`, start, check the log and the smoke test.

The old server does start on the new database, and must not be left on it: it
seeds its own 24 designs beside the 21 new ones (45 listed, retired versions
listed again), puts the 131 old placements back while the engine's 1,442
things and their events stay in the tables, and knows nothing of what this
release changed. Restoring the backup discards everything written since:
new accounts, sessions, agent keys, designs and cargo changes. To keep those,
copy their rows (`players`, `agent_keys`, `sessions`, `identities`,
`identity_grants`, `ships`, `ship_cargo`, and players' own `designs`,
`design_owners` and `design_stats`) from the set-aside database into the
restored one by hand, with both servers stopped, before starting the old one.


### Release: public access controls

What this release brings: drafts are private; a design has a strict schema, a
size cap and an account a quota; moderation (hide, hold, suspend) behind an
admin key; limits that are shared out fairly (Limits: fair before tight);
pictures drawn in a fair queue; a ceiling on the design store and a floor on
the disk. Rehearsed on a copy of the hourly backup `adf-20261128T0000Z.db`
with `node tools/harden/rehearse2.mjs <dir>` (upgrade, rollback, forward
again: see the end of this section).

**What changes in the database at first start.** Three small tables are
added (`hidden_designs`, `suspended_accounts`, `publish_holds`) and two
indexes on `design_owners` (`recent_designs`, `recent_owner_designs`).
Nothing else: no row of `players`, `agent_keys`, `sessions`, `ships`,
`ship_cargo`, `designs` or `design_stats` is changed, Season 0 is the same 45
designs (`shared/` and `content/` are the same files as live), and the
engine's tables and terrain are untouched. There is no migration to wait for.

**Environment** (the `adfuturum` unit):

| Variable | Value |
| --- | --- |
| `ADF_TERRAIN_REBASE` | **Must NOT be set for this release.** The terrain does not change. Set, it would silently drop the stored ground edits and plans. Step 6 checks that it is absent. |
| `ADF_ADMIN_KEY` | New, optional, and only with the owner's approval: a long random string for moderation and the owner's counters. In an `EnvironmentFile` readable only by `admin`, never in the unit (step 2). The live unit has no such file today. Without the key those routes answer 404 and everything else works. |
| `ADF_DESIGN_STORE_MB`, `ADF_DISK_FLOOR_MB` | New, optional. Leave unset: 1,024 MiB of designs, and a floor of 50 GiB free (the host has about 1.1 TB free). |
| `NODE_ENV`, `PORT`, `DATA_DIR`, `PUBLIC_URL`, `ADF_WORLD`, `ADF_TRUST_PROXY`, `WINDOW_DAYS` | Unchanged (`production`, `4310`, the live `data/`, `https://adfuturum.space`, `founder`, `loopback`, `14`). |

**Steps.** `LIVE` is the live project folder, `TREE` the release tree,
`B=/home/admin/adf-backups/<date>-pre-access`. The server and the client go
out together: the client's stream fallback and its handling of the new
answers are part of the release.

1. Build the client in the release tree: `cd $TREE && npm run build` (it
   writes `$TREE/dist`, which nothing serves). Check that this release brings
   no content and no dependency:
   `rsync -an --delete --itemize-changes $TREE/content/ $LIVE/content/` and
   `rsync -an --delete --itemize-changes $TREE/shared/ $LIVE/shared/` print
   nothing, and `diff $TREE/package.json $LIVE/package.json` prints nothing.
   If either `rsync` prints a line, stop: a content change reseeds the
   founder's designs and is a different release.
2. The admin key. Do exactly one of these.
   - **(a) The owner has approved a key.** Make the file, readable by `admin`
     alone, and point the unit at it with a drop-in:

         (umask 077; printf 'ADF_ADMIN_KEY=%s\n' "$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))")" > /home/admin/.config/adfuturum.env)
         stat -c '%a %U' /home/admin/.config/adfuturum.env        # must print: 600 admin
         mkdir -p ~/.config/systemd/user/adfuturum.service.d
         printf '[Service]\nEnvironmentFile=/home/admin/.config/adfuturum.env\n' > ~/.config/systemd/user/adfuturum.service.d/admin-key.conf

     The key is never printed, pasted into a chat or put in the unit file.
     Read it when needed with `. /home/admin/.config/adfuturum.env` in a
     shell, which leaves it in `$ADF_ADMIN_KEY`.
   - **(b) No approval yet.** Do nothing here: no file, no drop-in. The
     release deploys the same. `/api/admin/*` answers 404, so there is no
     moderation and no counters until the key is added: to add it later, do
     (a) and then `systemctl --user daemon-reload && systemctl --user restart adfuturum`
     (a restart: see step 8).
3. `systemctl --user stop adfuturum`.
4. Back up, with the server stopped: `mkdir -p $B`;
   `node -e "new (require('node:sqlite').DatabaseSync)('$LIVE/data/adf.db').exec(\"VACUUM INTO '$B/adf.db'\")"`;
   `tar czf $B/source-before.tgz -C $LIVE --exclude=node_modules --exclude=data .`;
   `cp ~/.config/systemd/user/adfuturum.service $B/adfuturum.service.before`.
   Check the copy opens and holds the players:
   `node -e "const d=new (require('node:sqlite').DatabaseSync)('$B/adf.db',{readOnly:true});console.log(d.prepare('PRAGMA integrity_check').get(), d.prepare('SELECT count(*) n FROM players').get())"`
   prints `integrity_check: 'ok'` and `n`, the number of players (4 at the time of writing).
5. Copy the code and the build:
   `for d in server shared docs client tools content dist; do rsync -a --delete $TREE/$d/ $LIVE/$d/; done`.
   (`content/` and `shared/` are in the list so that the list is the same every
   release; step 1 showed they do not change. `data/` and `node_modules/` are
   not in it and are not touched.)
6. `ADF_TERRAIN_REBASE` must not be set, anywhere:
   `grep -c ADF_TERRAIN_REBASE ~/.config/systemd/user/adfuturum.service` prints `0`, and
   `grep -rc ADF_TERRAIN_REBASE ~/.config/systemd/user/adfuturum.service.d/ /home/admin/.config/adfuturum.env 2>/dev/null`
   prints `0` for each file it names (or nothing, in case (b)). If it is
   there, remove the line before going on.
7. `systemctl --user daemon-reload && systemctl --user start adfuturum`.
8. Check, in this order.
   - The log: `journalctl --user -u adfuturum -n 50 --no-pager` shows the
     listen line (`ad-futurum prod on http://127.0.0.1:4310`) and no
     `world terrain mismatch`, no `season0:` warning and no `storage:` line
     (a `storage:` line means a bound is near: read it).
   - Public reads: `curl -s 'localhost:4310/api/designs?published=1&limit=100' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).designs.length))"`
     prints `45` or more (45 founder designs plus whatever players have published);
     `curl -s -o /dev/null -w '%{http_code}\n' 'localhost:4310/api/sites/jezero/snapshot?kind=machine&x=-768&z=-1408&radius_m=1024'`
     prints `200`;
     `curl -s localhost:4310/api/sites/jezero/placements -H 'Accept-Encoding: gzip' -o /dev/null -w '%{size_download}\n'`
     is about 17 kB.
   - Drafts are private. With a session token of your own in `$T`
     (sign in at the site, or `POST /api/auth/signin`):

         ID=$(curl -s localhost:4310/api/designs -H "Authorization: Bearer $T" -H 'Content-Type: application/json' -d '{"design":{"name":"Deploy check","parts":[{"type":"box","material":"aluminum","size":[1,1,1]}]}}' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).id))")
         curl -s -o /dev/null -w '%{http_code}\n' localhost:4310/api/designs/$ID                                 # 404: a visitor
         curl -s -o /dev/null -w '%{http_code}\n' localhost:4310/api/designs/$ID -H "Authorization: Bearer $T"   # 200: its owner
         curl -s -o /dev/null -w '%{http_code}\n' -X DELETE localhost:4310/api/designs/$ID -H "Authorization: Bearer $T"   # 204

   - Reserved names: `curl -s localhost:4310/api/auth/signup -H 'Content-Type: application/json' -d '{"name":"Founder","password":"0123456789"}'`
     prints `{"error":"name_reserved"}` (no account is made).
   - Moderation, case (a): `. /home/admin/.config/adfuturum.env; curl -s localhost:4310/api/admin/stats -H "Authorization: Bearer $ADF_ADMIN_KEY" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(j.storage,j.caller)})"`
     prints the storage figures (`design_bytes`, `design_bytes_max: 1073741824`, ...)
     and `{ address: '127.0.0.1', group: '127.0.0.1' }`; the same `curl`
     without the header prints `{"error":"auth_required"}`. Case (b): both
     print `{"error":"Endpoint not found"}`.
   - The journey: `node tools/deploy-smoke.mjs 4310 <a folder on disk, not /tmp>` ends with `no errors`.
   - Visitors' addresses, case (a): every limit that is shared out depends on
     the server seeing each visitor's own address through the tunnel. Ask the
     counters through the public address, from two networks, and read `caller`
     (the asker's own address as the server sees it, and its group):

         curl -s https://adfuturum.space/api/admin/stats -H "Authorization: Bearer $ADF_ADMIN_KEY" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).caller))"

     From the host this must print the host's public address, the one
     `curl -s https://adfuturum.space/cdn-cgi/trace | grep ip=` prints, and not
     `127.0.0.1` or `::1`. From a phone on mobile data (any app that can send
     a header: Shortcuts' "Get Contents of URL", or `curl` in a terminal app;
     the route takes the key in the `Authorization` header only) it must print
     the phone's address, with a `group` different from the host's: for IPv4
     the address itself, for IPv6 its /48. If both print the same address, or
     a loopback one, every visitor is one group and shares one group's limits
     (two regional streams, 30 sign-up attempts a minute, one read budget of
     50 ms a second, 32 MiB a day): fix the proxy header handling (`ADF_TRUST_PROXY`, Client
     address) before announcing the site. Without a phone that can send the
     header: open the public site on the phone, and `reads.groups` in the same
     answer (the address groups the read budget has seen since the start)
     must then be one more than before. Case (b): this check cannot be made
     until the key is set.
   - The players: the same count as in step 4 from
     `node -e "console.log(new (require('node:sqlite').DatabaseSync)('$LIVE/data/adf.db',{readOnly:true}).prepare('SELECT count(*) n FROM players').get())"`.

   The restart ended every open stream (browsers reconnect by themselves) and
   reset what the server keeps in memory: the hour's sign-up count, read
   budgets, lockouts, the day's storage shares and the render queue. The
   picture cache trims itself at start. Sessions and agent keys are in the
   database and are not affected.

**If something is wrong after the deploy: roll forward, do not roll back.**
A rollback is for a server that does not start or does not serve. When one
thing is wrong and the rest works, fix that thing:

- A limit is too tight or wrong: the numbers are constants at the top of
  `server/limits.js`, `server/read-budget.js`, `server/capacity.js`,
  `server/previews.js`, `server/input.js`, `server/events.js` and
  `server/world-stream.js`. Change
  the number in `$TREE`, `rsync -a $TREE/server/ $LIVE/server/`, restart.
- Saves answer `storage_full`: read `storage` in `/api/admin/stats` or the
  `storage:` line in the log; raise `ADF_DESIGN_STORE_MB` or lower
  `ADF_DISK_FLOOR_MB` in the unit (`0` turns the floor off), restart.
- A name is wrongly reserved: edit the lists in `server/input.js`, copy that
  file, restart. Accounts already made are never affected.
- Moderation misbehaves: remove the drop-in from step 2 and restart; the
  routes answer 404 and what is already hidden or suspended stays so.
- The client is wrong and the server is right: rebuild and copy `dist/` and
  `client/` alone; no restart is needed.

**Rollback.** The old code does start and serve on the database this
release leaves (rehearsed: every row of the tables above the same before and
after), so the database is not restored. Say plainly what going back gives up,
because players will have been told otherwise by then:

- **Drafts become public again.** Every unpublished design is readable by
  anyone by its id and appears in the open list, including drafts saved
  after this release, under its promise that they were private.
- **Hidden designs are restored** to public view, and an owner held by a
  hide can publish again.
- **Suspended accounts are restored**: they sign in, and their agent keys work.
- Reserved callsigns can be registered, and stay registered afterwards.
- The round 1 blockers are open again: no size cap, quota or store ceiling
  on designs (one account can fill the disk), previews of any size without
  an account, and four addresses can close sign-up for the hour.

The old code ignores `hidden_designs`, `suspended_accounts` and
`publish_holds` and leaves them as they are, so rolling forward again puts
every hide, hold and suspension back in force (rehearsed). What was done
while the old code ran is not undone by that: a design a held owner
published stays published until someone withdraws it, an account made under
a reserved name keeps it, an oversized design stays stored.

For that reason a rollback is kept as short as it can be, and the release
goes back as soon as the fault is fixed.

Never stop `adfuturum-tunnel` or `adfuturum-ngrok` while they are transient
units (they are today: `systemctl --user show adfuturum-tunnel -p Transient`):
a stopped transient unit is deleted, cannot be started again by name, and the
site stays offline until someone recreates it with its token. While the game
server is stopped the public address answers with the tunnel's own error
page, which is the closed entrance this procedure needs.

1. Nothing to do at the entrance: leave both tunnel units running.
2. `systemctl --user stop adfuturum`.
3. Keep what is there: `mkdir -p $B/after`;
   `node -e "new (require('node:sqlite').DatabaseSync)('$LIVE/data/adf.db').exec(\"VACUUM INTO '$B/after/adf.db'\")"`.
4. Restore the code and the build: `mkdir -p $B/before && tar xzf $B/source-before.tgz -C $B/before`;
   `for d in server shared docs client tools content dist; do rsync -a --delete $B/before/$d/ $LIVE/$d/; done`.
   The database stays where it is. (Restore `$B/adf.db` over it only if the
   data itself is damaged: that discards every account, design and cargo
   change made since step 4 of the deploy.)
5. The unit is as it was: the drop-in from step 2, if any, may stay (the old
   code reads `ADF_ADMIN_KEY` for the founder's machines only).
   `ADF_TERRAIN_REBASE` stays unset.
6. `systemctl --user daemon-reload && systemctl --user start adfuturum`, then
   the log, the public reads and the journey from step 8 of the deploy. The
   draft, reserved-name and moderation checks will fail: that is what was
   given up.
7. Fix what was wrong in `$TREE` and deploy again from step 3 of the deploy
   with a new backup folder (`B=...-2`: `VACUUM INTO` refuses to overwrite the
   first one), then run all of step 8. Check the entrance is still up:
   `systemctl --user is-active adfuturum-tunnel` and
   `curl -s -o /dev/null -w '%{http_code}\n' https://adfuturum.space/api/world` prints `200`.

**Rehearsal** (`tools/harden/rehearse2.mjs`, newest hourly backup, live code
then this tree then live code then this tree, one server on the file at a
time). The live code added four accounts (three of them under names the old
round 2 filter refused or the new one reserves: Space Cadet, Leon,
Moderator), an agent key, a draft with a field the new schema refuses, a
published design, a design deleted while another ship carried it, and cargo
of five designs. On upgrade: every row of `players`, `agent_keys`, `ships`,
`ship_cargo`, `designs`, `sessions`, `identities`, `identity_grants`,
`manifest` and `design_stats` identical before any write; integrity and
foreign keys clean; old sessions and the old key work; all three names sign
in; all 52 designs read by their owners (founder designs by anyone); the
four retired founder designs resolve by id, are not listed and are refused
for new cargo (404, as on live), and the ship that holds one adds and removes
copies; the deleted design is 404 for others and stays on the ship that
held it; an MCP save with the old key came back with both pictures.
On rollback: the same tables identical, and the five losses above measured
(200, 200, 200, 200 and 201 where this release answers 404, 404, 403, 401 and
409). Forward again: identical, and the hide, hold and suspension in force.

### Release: onboarding and the MCP link

These release steps describe Round 4 by itself. A combined release with the
Mars economy also includes the economy and landing schemas, design stats v4
and changes under `content/` and `shared/`.

After sign-up, the game shows an MCP link the player can give to their agent.
The screen is also available from the account view. The link uses the same
agent key as the bearer header and is disabled when that key is rotated or
revoked.

**Database.** No schema change or migration. The link is built from the
existing agent key when the server returns it. The database still stores
the key's hash in `agent_keys`.

**Environment.** No new variables or values for the game or the tunnel.
`PUBLIC_URL` is already set to the public address. Keep
`ADF_TERRAIN_REBASE` unset and leave the tunnel units running.

**Steps.** `LIVE` is the live project folder, `TREE` the release tree and
`B=/home/admin/adf-backups/<date>-pre-onboarding`.

1. Run the tests with `DATA_DIR` set to a test directory on disk. Build
   the client in the release tree with `cd "$TREE" && npm run build`.
   Compare `content/` and `shared/` to live with
   `rsync -an --delete --itemize-changes "$TREE/$d/" "$LIVE/$d/"` for each
   directory. Expect no changes there or in `package.json` and
   `package-lock.json`.
2. Stop the game with `systemctl --user stop adfuturum`. Back up the
   database and code before copying anything:

       mkdir -p "$B"
       node -e 'const [src, dest] = process.argv.slice(1); new (require("node:sqlite").DatabaseSync)(src).prepare("VACUUM INTO ?").run(dest)' "$LIVE/data/adf.db" "$B/adf.db"
       tar czf "$B/source-before.tgz" -C "$LIVE" --exclude=node_modules --exclude=data .

   Check the copy opens and note the number of players:

       node -e 'const d = new (require("node:sqlite").DatabaseSync)(process.argv[1], { readOnly: true }); console.log(d.prepare("PRAGMA integrity_check").get(), d.prepare("SELECT count(*) n FROM players").get())' "$B/adf.db"

   It prints `integrity_check: 'ok'` and `n`. Also keep the unit:
   `cp ~/.config/systemd/user/adfuturum.service "$B/adfuturum.service.before"`.
3. Copy the code and the build. `dist` is copied WITHOUT `--delete`: a
   browser that has the site open holds the old page, and that page still
   asks for the old hashed files in `dist/assets` (lazy chunks, scenes it has
   not opened yet). Deleting them breaks every such visitor until they
   reload; leaving them costs a few megabytes.

       for d in server shared docs client tools content; do rsync -a --delete "$TREE/$d/" "$LIVE/$d/"; done
       rsync -a "$TREE/dist/" "$LIVE/dist/"
4. Run `systemctl --user start adfuturum`. Check the listen line and errors
   in `journalctl --user -u adfuturum -n 50 --no-pager`. Check the player
   count (the same command on `$LIVE/data/adf.db` prints the `n` of step 2)
   and public reads for `/api/world` and
   `/api/designs?published=1&limit=100`. With no OAuth credentials set,
   `/api/auth/providers` should report every provider off. The journey:
   `node tools/deploy-smoke.mjs 4310 <a folder on disk, not /tmp>` ends with
   `no errors`.
5. The link, without making an account (an account cannot be deleted, and
   each one is given a ship). A dead key must be refused, the plain address
   must still serve visitors, and no answer may repeat the key:

       K=adfk_$(printf 'A%.0s' $(seq 43))
       curl -s -X POST localhost:4310/mcp/$K -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'          # {"error":"auth_required"}
       curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:4310/mcp -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'   # 200
       curl -s -o /dev/null -w '%{http_code}\n' localhost:4310/mcp/$K                                           # 405
       curl -s localhost:4310/.well-known/oauth-protected-resource/mcp/$K                                       # {"error":"Endpoint not found"}

   Then, with an account that already exists (the owner's): sign in on a
   phone, open the callsign, AGENT, COPY, give the link to an MCP client and
   call `ships_list`; revoke the key under KEYS and see the next call
   refused. The whole browser flow with throwaway accounts is
   `node tools/onboard/flow.mjs <port> <folder on disk> <public origin>`: run
   it on staging, not on live, since it makes four accounts.

**Rollback.** Previously copied links stop working. Existing bearer keys
still work on `/mcp`. Stop the game, unpack the old code beside the backup
(`mkdir -p "$B/before" && tar xzf "$B/source-before.tgz" -C "$B/before"`),
copy it back with the two commands of step 3 and `$B/before` in the place of
`$TREE` (again without `--delete` on `dist`: browsers opened since the deploy
hold the new page), then start the game and check the log and public reads. The old
client has its Factory AGENT view again and shows the header command. Keep the current database so
accounts and game changes made after deploy are preserved. Leave the
tunnel units running.

### Release: the economy

This release takes live from commit `896216f` (founder mode, Round 3) to the
market tree: Round 4's onboarding and MCP link (merged in), the economy
(meter, accounts, pay and give, the market, materials, the fabricator),
landing with three ships a login and plots, open mode with the exhibit fenced
off, the public reactors, design stats v5 (shipping energy in no number) with
22 corrected Season 0 designs, new site layouts and programs, the site grid on
which players' generators, banks and fabricators trade power by posted offers
and redeem title at par, an audit of the books at every sol boundary with a
public read, and every battery landing at 30%. It replaces "Release: onboarding and the
MCP link" above: do not run that one first.

Stamped at `f0c6869`. Every phase ran at `8f7f562` on copies of
`adf-20261130T2000Z.db`, with `node tools/deploy/rehearse.mjs <phase>`
through `server/index.js` with production's environment, and no test cargo
unless a phase says so. The tamper check ran at `f0c6869`.
- **Code:** `8f7f562` runs the server code of `3f227e3`. Since `3f227e3`,
  `git diff --stat 3f227e3 f0c6869 -- server shared content client` shows
  only the three client files of `d48b8f6`, the owner's approved intro text:
  `client/src/ui/account.js`, `client/src/ui/play-text.js` and
  `client/src/ui/style.css`. Every other commit since touches only PLAN.md,
  docs and tools; after `8f7f562`, only PLAN.md and `tools/econ`.
- **Suite:** `npm test` in a clean export of `48f60b9`, which has the same
  code as `8f7f562`, gave 511 tests, 510 pass, 0 fail, 1 skipped, at load
  average 3.

Two earlier passes, at `441f2ed` and `d1e5fb9`, gave the same migration. The
outputs are in `tools/deploy/rehearsal/`.

**Decisions for a person, before step 1.**

1. The owner's go for the deploy itself.
2. `ADF_LANDING=on` from this deploy.
   - With the switch on before the close, the landing time is the close
     itself (10 Dec 01:21:13 UTC), fixed at the first start. The ships land
     by themselves then; nothing lands on the day of the deploy.
   - Left off, ships wait in transit.
   - Switched on after the close, they land a minute after that start. This
     also holds when a time was reserved earlier and the switch was then off
     across the close. A reserved time behind the world's last write is
     reserved again, a minute after the start that turns the switch on, and
     the world is held at the new time only. Before this release that order
     froze the world (council finding 1).
   - Turning the switch off is safe at any time and lands nothing.
   - At the close, ships are taken in rounds: every login's first ship with
     cargo, in sign-up order, then every second ship, then every third.
     Ships beyond the spots (53 at Jezero, 66 at Korolev) wait in transit.
   - A ship the world refuses stays in transit, with its reason in the log
     and in the window's record, and the others land. One refused ship no
     longer holds the landing or the world.
   - A landing interrupted after the world landed a ship and before its
     record was written (a failure or a kill) is put right by the next run
     from what the world holds. The ship counts as landed, with the plot,
     things and time the world gave it, and the other ships are planned
     around it. The log says `landing: N ship(s) the world had landed
     without a record, recorded from the world`, and the window's record
     lists them under `restored`. Each ship's record keeps the pieces left
     aboard it. After any restart, the window's summary lists every piece
     left aboard, and only this window's ships. Before this release, the retry
     re-planned such a ship: with a spare spot it recorded the wrong place,
     and with the field full it counted the landed ship as waiting
     (council round 2).
3. The three legacy accounts (bia, test, Prime) hold `players.balance_J =
   1e13` from before accounts. The first start sets it to zero. Under
   MARKET.md money is the energy in a player's banks, and that column is not
   read. Nobody loses anything they could spend.
4. The callsign PUBLIC is taken for the public reactors' owner. The first
   start refuses to place them if an account holds it. Live has none.
5. Admin key: none, as before.
6. `ADF_GRID` is read at start and defaults to on. Player generators, banks
   and fabricators at a site trade power by posted offers and redeem title
   at par. The exhibit and public reactors stay off the grid. Set
   `ADF_GRID=off` and restart to settle and close open power offers and links.
   New offers and redemptions then return `grid_off`. Priced sockets still
   work. Unset the switch and restart to resume grid trading.

   On deploy day nobody has a plot, so nothing is on the grid until the
   landing.
7. Every battery lands at 30% (`LANDING.charge_fraction` 0.3 in
   `server/landing.js`), machines included. A stock bank opens its owner's
   account at 1.769 GJ instead of 5.897 GJ. This is read only when ships land,
   never at the deploy.
8. Known and accepted. A browser with the old page open keeps working until
   reloaded. It shows ships 1 and 2 only and no economy line. (The intro
   text is no longer Round 4's draft: the owner approved new wording on 30
   Nov, and it is in this release.)
9. Who reads the books after the deploy, and how often (step 8). The read
   is public: `curl -s localhost:4310/api/sites/jezero/books`, and the same
   for `korolev`. It says `pending` until the first sol boundary after the
   start, up to 24.7 hours later. After that it should say `clean`.
10. Who rehearses the close on 9 December and watches it (step 9). The
    close is 10 Dec 01:21:13 UTC, which is 9 Dec 22:21 in Brasília.
11. The tunnel, the owner's to decide. Until the tunnel is redone, every
    agent link (`/mcp/<key>`) a player's agent calls is written into the
    cloudflared journal and the ngrok inspector, so anyone who reads those
    can act as that player until the key is revoked. Either the tunnel is
    redone before the deploy, or the deploy goes ahead with that known.
    Not decided.

**What the first start does, in this order** (measured on the copy):

1. Accounts (`server/account-store.js`):
   - `ships` is rebuilt so a login can hold three ships. The five existing
     rows are kept as they were, and each of the five accounts gets ships 2
     and 3 (`created_via` `grant`, bay mode, empty).
   - Tables `landings`, `landing_windows` and `landing_times` are created.
2. The engine's tables `world_site_planning` and `world_deadline_failures`,
   then the economy's 28 `econ_*` tables, all empty:
   - the meter;
   - titles and the ledger;
   - gifts and charges, with the archive of the recharge log;
   - the market, with the grid's offers, links and redemptions;
   - the grid's round, clock, payments and stopped links;
   - the books' audits and where each is up to (`econ_books`,
     `econ_book_progress`, `econ_book_invoices`, `econ_book_meter`,
     `econ_book_titles`);
   - deliveries, with their archive, carry and cut;
   - trades, holds, sockets, soil costs, and asset and bank moves.


   The grid's settings are environment and code, not rows. No economy row
   is migrated: the backup has no economy table at all (`check.mjs` prints
   `economy tables 0`). Only the meter writes at once. The rehearsal's copy
   was 43 minutes old, and the start wrote 590 meter rows covering that gap.
   After 32 minutes there were 713 meter rows and 796 recharge rows.
3. `players.balance_J` is set to zero for the three legacy accounts.
4. Season 0 is seeded again:
   - 23 new founder designs are added and 22 retired. Retired versions stay
     readable by ID under `file@id`, so 72 designs in all.
   - The player PUBLIC is added.
   - The landing time is reserved: one `landing_times` row with the close.
5. The world starts:
   - 104 placements adopt their corrected designs, with their battery energy
     unchanged. No machine changes design: the 80 FOUNDER machines keep their
     IDs, state and plans.
   - Programs: 26 changed (the quarry teams, carriers and others), 3 added
     (Korolev excavator-3, excavator-4, hauler-1) and 1 removed (Korolev
     grader-4). The four fill-stock graders stand parked as `cancelled`.
   - The six public reactors are placed (`public-<site>-reactor-<n>`).
   - The meter starts. Plans made under the old physics are closed on the old
     model and replanned. The time since the last backup is recorded as a
     pause.
   - Stored design stats: the 49 old rows stay at v2, and the 23 new
     founder designs are stored at v5. A reader of a design whose row is
     older gets v5 stats, computed on the read, and the row is rewritten
     at v5. In the rehearsal, `GET /api/designs/b202dfe7811c` (v2) answered
     200 with `cost_J` and no `shipping_J` or `landed_cost_J`, and its row
     became v5. The engine computes v5 itself meanwhile.
6. Unchanged: every session, agent key, identity, ship's cargo, the
   `manifest` table, every player's design row, the window
   (`closes_at` 2026-12-10T01:21:13.042Z) and the 1,369 placement rows.
   There is no terrain mismatch, so `ADF_TERRAIN_REBASE` stays unset.

At `8f7f562` the first start answered after 1.62 s, a second start after
0.88 s, and restarts after three `SIGKILL`s while the world ran after 0.57
to 0.62 s. Earlier passes measured 0.63 to 1.49 s across nine first
starts. On a host loaded by other work (load average about 30), one
first start took 3.81 s, and its first public reads answered 429
`read_budget`. Asked again a few seconds later, they answer. Integrity and foreign keys passed every time. Accounts, designs,
ships, holds, placements and the landing tables were unchanged across
restarts. Straight after the start, the books read answered `pending` at
both sites with nothing listed.

**Environment** (the `adfuturum` unit; described here, not printed):

| Variable | Value |
| --- | --- |
| `ADF_WORLD` | `open` (was `founder`) |
| `ADF_LANDING` | `on` (new) |
| `ADF_GRID` | unset (the grid on). See decision 6. |
| `ADF_TERRAIN_REBASE` | stays unset |
| `ADF_DEV_PLACE` | must be unset. Set to `1`, it opens a route that makes plots and places things anywhere. `grep -c ADF_DEV_PLACE ~/.config/systemd/user/adfuturum.service` prints `0` (it counts lines, printing nothing of the unit). |
| `NODE_ENV`, `PORT`, `DATA_DIR`, `PUBLIC_URL`, `ADF_TRUST_PROXY` | unchanged (`production`, `4310`, the live `data/`, `https://adfuturum.space`, `loopback`) |

Do not run `systemctl --user cat` or `show` on the `adfuturum*` units, and do
not print the tunnel unit: it holds a token. Edit only the `adfuturum` unit,
with an editor, and leave the tunnel units running.

**Before the go** (none of these touches live):

- The audit still reports a planted fault (`tools/econ/audit-tamper.mjs`,
  the independent reviewer's tool). Run it from an export of the tree being
  deployed, with a scratch folder outside the tree:

      node tools/econ/sim.mjs --sols 4 --seed 1 --switch sockets,delivery,fabricator,grid --data <scratch>/tamper-sim4 && node tools/econ/audit-tamper.mjs <scratch>/tamper-sim4 <scratch>

  It needs the 4 sols and the grid switch: with fewer sols or no `grid`
  there is no grid buy receipt to edit. On a quiet host the simulation
  takes about 7 minutes and the check about 20 s, with about 5 GB of
  scratch at its peak. Delete `<scratch>/tamper-sim4` afterwards.
  - A pass prints `baseline` as `clean`, each planted case (`A-overpay`,
    `A2-overpay-progress`, `B-installments`, `B2-installments-progress`,
    `C-stored-totals`) as `reported` with the checks that caught it, and
    `PASSED: the baseline is clean and every planted fault is reported`.
    It exits 0.
  - Exit 1 (a `MISSED` case or a baseline `NOT CLEAN`) stops the deploy.
  - Exit 2 with `NOTHING TO EDIT` means the simulation made no grid buy
    receipt or open buy order. Check the arguments.

  At `f0c6869` on the rehearsal's database it passed in 20.9 s, with exit 0,
  and again on a second database from the same command. (Before that
  commit the tool audited without the world. It reported a spurious
  `charge` fault in the unfinished last sol when the simulation stopped
  with a machine mid-charge; the reviewer proved it an artifact.)
- Round 4's conditions, on staging (never on live: the flow makes four
  accounts):
  - `node tools/onboard/flow.mjs <staging port> <a folder on disk> <staging's public origin>`
    passes 110 of 110 checks and ends with `no errors`;
  - `node tools/deploy-smoke.mjs <staging port> <a folder on disk>` ends
    with `no errors`.

**Steps.** `LIVE` is the live project folder, `TREE` the release tree,
`B=/home/admin/adf-backups/<date>-pre-economy`.

1. In the release tree: `DATA_DIR=<a test folder on disk> npm test` passes, and
   `npm run build` writes `dist` (about 1.5 s). Run the suite on a quiet
   host. One test depends on host load: `server/test/hardening.test.js`
   ("drafts are private across HTTP, MCP, cached previews and packing")
   once answered `read_budget` in a full run at load average 30, and passes
   alone. If it fails in a full run on a busy host, re-run it alone
   (`DATA_DIR=<the same folder> node --test server/test/hardening.test.js`)
   and go on only if it passes. Any other failure stops the deploy.

   Check that live is still `896216f` and that nobody changed it by hand:

       mkdir -p "$B/expected" && git -C "$TREE" archive 896216f | tar -x -C "$B/expected"
       for d in server shared content; do rsync -anc --delete --itemize-changes "$B/expected/$d/" "$LIVE/$d/"; done

   It should print nothing. Anything it prints is a change made on live. It
   must be taken into the tree, or the deploy stops here.
2. Read the newest hourly backup and keep its output:
   `node "$TREE/tools/deploy/check.mjs" "$(ls /home/admin/adf-backups/hourly/adf-*.db | sort | tail -1)"`.
   On 30 Nov it printed `players 6 ... bia balance_J=10000000000000 ...`,
   `ships 5 (#1: 5); limit 2`, `designs 49`, `things 1449: FOUNDER 80 machines,
   FOUNDER 1369 placements; programs 40`, `economy tables 0`.

   Stop here if `economy tables` is not 0. Live has never run the economy,
   so it should have no `econ_*` table. This release makes those tables
   from nothing, and it no longer carries the migrations that rewrote
   tables from the economy's own development. If an `econ_*` table is
   there (someone ran a development build on live), the first start would
   fail on its old shape. Find out where it came from before going on.
3. `systemctl --user stop adfuturum`. It took 0.04 s on the copy.
4. Back up with the command the backup unit uses
   (`/home/admin/adf-backups/hourly.sh`), writing to `$B`:

       mkdir -p "$B"
       /usr/local/bin/node -e "const d=new (require('node:sqlite').DatabaseSync)(process.argv[1],{readOnly:true});d.exec('PRAGMA busy_timeout=5000');d.exec(\"VACUUM INTO '\"+process.argv[2]+\"'\");d.close();const c=new (require('node:sqlite').DatabaseSync)(process.argv[2],{readOnly:true});const r=c.prepare('PRAGMA integrity_check').get();if(r.integrity_check!=='ok')process.exit(2);console.log('ok',c.prepare('SELECT count(*) n FROM players').get().n,'players')" "$LIVE/data/adf.db" "$B/adf.db"
       tar czf "$B/source-before.tgz" -C "$LIVE" --exclude=node_modules --exclude=data .
       cp ~/.config/systemd/user/adfuturum.service "$B/adfuturum.service.before"

   It prints `ok 6 players` (0.04 s on the copy). If it prints anything
   else, start the old server again and stop.
5. Copy the code, the content and the build. `content/` is copied with
   `--delete`: every design file in `content/season0` is seeded. `dist` is
   copied WITHOUT `--delete`, because open pages still ask for the old hashed
   files. In the rehearsal 18 old assets stayed beside the 43 new ones.

       for d in server shared docs client tools content; do rsync -a --delete "$TREE/$d/" "$LIVE/$d/"; done
       rsync -a "$TREE/dist/" "$LIVE/dist/"

   The rehearsal copied it in 0.39 s. `package.json` and `package-lock.json`
   are unchanged since `896216f`, so `node_modules` stays as it is.
6. Check `grep -c ADF_DEV_PLACE ~/.config/systemd/user/adfuturum.service`
   prints `0`. In the `adfuturum` unit, change `ADF_WORLD` from `founder` to `open` and
   add `ADF_LANDING=on`. Then
   `systemctl --user daemon-reload && systemctl --user start adfuturum`.
7. Checks, with the output the rehearsal gave:
   - `journalctl --user -u adfuturum -n 50 --no-pager`: the line
     `ad-futurum prod on http://127.0.0.1:4310  data=...`. No
     `world terrain mismatch`, `season0:`, `landing:` or `startup:` lines;
     "slow scheduler step" lines are normal.
   - `curl -s localhost:4310/api/world`: `closes_at` `2026-12-10T01:21:13.042Z`,
     `players` 5, ships `{"jezero":0,"korolev":0}`.
   - `node "$TREE/tools/deploy/check.mjs" "$LIVE/data/adf.db"` (read-only, as the
     backup unit reads it). Expected, beside step 2's numbers:
     - integrity ok;
     - `players 7`: the same six, PUBLIC added, no `balance_J`;
     - `sessions` and `agent_keys` as in step 2;
     - `ships 15 (#1: 5, #2: 5, #3: 5); limit 3; cargo rows 0`;
     - `designs 72, founder seeds 46 current and 26 retired; design_stats v2: 49, v5: 23`
       (v5 grows as designs are read);
     - `things 1455: FOUNDER 80 machines, FOUNDER 1369 placements, PUBLIC 6 placements; programs 42`;
     - `economy tables 28`;
     - `landing_times [{"closes_at":"2026-12-10T01:21:13.042Z","at":"2026-12-10T01:21:13.042Z"}]; landings 0`.
   - Public reads: `/api/sites/jezero/balances` gives `count` 0,
     `/api/sites/jezero/energy` gives 200 with generation,
     `/api/designs?published=1&limit=100` lists the founder's designs.
   - The exhibit: `node "$TREE/tools/deploy/exhibit.mjs" "$LIVE/data/adf.db" 10`.
     Expect 12 stopped by design (`at_grade` 6, `cancelled` 4,
     `no_soil` 2), 26 standing by with no program, no machine under 6%, and
     a few dozen changed in the ten minutes (27 to 33 in the rehearsals).
   - The MCP link checks of "Release: onboarding and the MCP link", step 5.
   - The smoke journey:
     `node "$TREE/tools/deploy-smoke.mjs" 4310 <a folder on disk>` ends with
     `no errors`.
   - On a phone, signed in as the owner, check each of these:
     - three ships;
     - an empty manifest showing `plot` fits, 0 placed;
     - no plot;
     - a balance of 0 J;
     - the economy line on Jezero;
     - AGENT, COPY, and `ships_list` through the link.
8. Two holds need a person after the deploy:
   - **A `books_error` hold.** When the economy cannot write a settlement in
     the same transaction as the world, the world stops the machines
     involved instead of letting the books and the world disagree.
     - Where to see it: they show `stopped` with reason `books_error`, and the
       journal has a line `world books_error {site, things, time, error}`.
       The books read below lists them under `books_errors`.
     - It is retried only at a restart. Live has no admin key, so a restart
       (`systemctl --user restart adfuturum`) is the only remedy. Check the
       journal afterwards; a hold that comes back after a restart is a fault
       to report, not something to repeat.
   - **The books read**, once after the deploy and then once a day. Only
     the server's own books read is a valid sol audit. A sol-range audit
     run by hand without the journal reports spurious `grid_meter` and
     `recharge_total` faults. The read:
     `curl -s localhost:4310/api/sites/jezero/books` and the same for
     `korolev`. Straight after the deploy each says `"last_audit":null,
     "verdict":"pending"`, with `books_errors`, `deadlines_deferred` and
     `grid_links_stopped` empty. From the first sol boundary after the start
     (up to 24.7 hours later), `verdict` should be `clean` with
     `violations: []`.
     - `violations` means the audit found the books and the world
       disagreeing. Keep the output and report it; nothing needs to be
       stopped for it.
     - `ledger_progress` shows the cursor while a new audit is running.
     - Anything in `books_errors` is the hold above.
     - A link in `grid_links_stopped` failed on its own and was stopped. The
       others keep running.
   - **A landing that misbehaves at the close.** Watch the journal at
     01:21 UTC on 10 Dec for these lines:
     - `landing: N landed, M waiting, E empty, K pieces kept`;
     - any `refused by the world and left in transit`.

     At the close the site may not answer for a while. The landing job lays
     out every ship in one go, and the server waits for it. With a first
     player's hold (a bank, four Fold arrays and a Pup) a ship takes about
     half a second. Measured with `tools/landing/close-cost.mjs` on a copy
     of the 16:00 UTC backup, at load average about 25 (the landing job's
     code is the same at `8f7f562`):
     - the five real accounts: 2.7 s;
     - 20 ships: 10.0 s;
     - 53 ships (all of Jezero's spots): 22.4 s;
     - both sites full (119 ships, the home rehearsal): 43 s.

     Holds with many machines take longer. Requests that arrive meanwhile
     wait, and answer once the landing is done. It is left in one go on
     purpose. If the server answered between ships, the world would run on
     while the job plans. It holds the landing time for one minute, and a
     plan longer than that (a full field on a busy host) would lose it and
     start again from the top.

     Switching `ADF_LANDING` off and restarting stops the landing safely. On
     again, it lands a minute after that start.
   - **A refused ship.** It stays in transit at its site with its hold, and
     its reason is in the log and in the window's record (`refused` in the
     `landing_windows` row). The others land.
     - In this window it gets no second chance. The job lands a window once,
       and once its record is written, neither a restart nor clearing the
       cause lands that ship. A restart before the record is written (the
       job fails and retries every minute) does land it, if the cause has
       gone by then.
     - The next chance is a later window. On 30 Nov the owner decided that
       a window closes every two weeks: the second landing is 24 Dec 01:21
       UTC, and how many ships land then depends on how many players have
       signed up. It is not built and not in this release. This release
       lands only the 10 December window. The same holds for a ship that
       was empty at the close, or that waited because the spots ran out: it
       stays in transit with its hold until a later window is built and
       closes.
     - What the operator does: tell the player their ship stayed in orbit
       and why, in plain words, and that the next landing is planned for
       24 December, once it is built. `landing_occupied` means a machine stood on
       the spot the plan gave it (the plan cannot see machines). `landing_`
       with another reason means the land rules refused the plot, and
       `landing_thing_exists` means a piece's ID was already taken. Report
       anything but `landing_occupied` as a fault. Landing it within this
       window would take a code change, which is not in this release.
9. On 9 December, rehearse the close once more on that day's backup, with
   the real holds untouched. In the release tree:

       node tools/deploy/rehearse.mjs trees        # only if the tree changed since the deploy
       B="$(ls /home/admin/adf-backups/hourly/adf-*.db | sort | tail -1)"
       node tools/deploy/rehearse.mjs window --backup "$B" --hold real
       node tools/deploy/rehearse.mjs home --backup "$B" --hold real

   Each runs on its own copy (`data/deploy/window-real/`,
   `data/deploy/home-real/`) with only that copy's close moved. They write
   `data/deploy/window-real-report.txt` and `data/deploy/home-real-report.txt`.
   The second lands the real holds the same way, then tells every landed
   machine that drives to charge from, then discharge into, each bank on
   its own plot, from where it landed. Expect:
   - every ship with cargo landed, or waiting with a reason;
   - in the window's record, no `unreached` and no piece kept for
     `no_way_out` (home-real prints both);
   - every machine and bank pair `ok` for charge and discharge;
   - `integrity ok, foreign keys 0`;
   - the books read answering (the server's own read, as in step 8).

   On 30 Nov every hold was empty, so the close landed nothing and recorded
   15 empty ships. That was still so on the 20:00 UTC copy at `8f7f562`.
   The home check was also tried on a copy of the 16:00 UTC backup with
   test holds for three accounts:
   - a first player's hold;
   - two banks, two Pups and a truck;
   - an excavator, a hauler, a fabricator and a bank.

   It found nothing unreached, nothing kept for `no_way_out`, and all 9
   machine and bank pairs charged and discharged.

   If the report shows a refusal or an error, decide before
   the close whether to turn `ADF_LANDING` off (decision 2). Then watch the
   journal at the close: 10 Dec 01:21 UTC, 9 Dec 22:21 in Brasília.
10. Roll back (below) if any of these happen:
   - the server does not answer within a minute, or restarts in a loop;
   - integrity is not ok;
   - `check.mjs` shows fewer sessions, keys, ships or designs than step 2;
   - the smoke journey reports page errors;
   - the exhibit shows machines stopped beyond the 12 expected, or under 6%.

   The decision is the person's. After about an hour, the next hourly backup
   is the first of the new release.

**Downtime.** On the copy, these steps took about 2 s of machine time:

| Step | Time |
| --- | --- |
| Stop | 0.04 s |
| Backup and its check | 0.04 to 0.07 s (2.91 s at `8f7f562`, the host busy with the other phases) |
| Code copy | 0.34 to 0.39 s |
| First start | 0.63 to 1.62 s (1.62 s at `8f7f562`; 3.81 s once on a busy host) |

The game is down while a person works through steps 3 to 6, usually 3 to 5
minutes.

**Rollback.** The old code cannot read the new plans. Started on the new
database, `896216f` answers, but it stops 7 excavators with
`invalid stored program or plan`. It also puts the 104 placements and 45
founder design rows back to the old designs, beside tables it does not know.
Never leave it on the new database. Rollback means restoring the backup, the
code and the build together:

1. `systemctl --user stop adfuturum`.
2. Database: move `$LIVE/data/adf.db`, `adf.db-wal` and `adf.db-shm` aside
   (keep them), then `cp "$B/adf.db" "$LIVE/data/adf.db"`.
3. Code: `mkdir -p "$B/before" && tar xzf "$B/source-before.tgz" -C "$B/before"`, then
   `for d in server shared docs client tools content; do rsync -a --delete "$B/before/$d/" "$LIVE/$d/"; done`
   and `rsync -a "$B/before/dist/" "$LIVE/dist/"` (no `--delete`: pages opened
   since the deploy hold the new build).
4. Unit: `cp "$B/adfuturum.service.before" ~/.config/systemd/user/adfuturum.service`,
   `systemctl --user daemon-reload && systemctl --user start adfuturum`.
5. Check:
   - `check.mjs` on the live database prints step 2's numbers again;
   - the log shows the listen line;
   - `/api/world` answers.

Rehearsed, the database took 0.02 to 0.07 s, the code 0.39 to 0.55 s, and the
old server answered after 0.56 to 1.83 s (0.01 s, 0.32 s and 0.56 s at
`8f7f562`). Players, sessions, keys, ships, cargo, designs and
design owners were equal to the backup.

What is lost is everything written after the backup, now only in the
set-aside database:
- new accounts, sessions and keys;
- design and cargo changes;
- the economy's meter, ledger and trades;
- any landing;
- grid trades, their links and redemptions;
- the books' audits.

To keep some of it, copy those rows by hand from the set-aside database, with
both servers stopped, as described under "Release: Season 0 bases and
founder mode".

**What the rehearsal showed besides.**

- A real player, signed in, the moment the server is up:
  - three ships, all at Jezero;
  - `plot: {fits: true, placed: 0}` in the manifest, and after one Fold
    array, room for 79 more;
  - no plot, no machines, a balance of 0 J at both sites;
  - empty market books;
  - pay and buy offers refused `no_plot`.
- Their agent on the Round 4 link lists 46 tools, `site_books` and `redeem`
  among them. `ships_list`, `manifest_get`, `balance_get({owner: "me"})`,
  `market_list`, `machines_list`, `land_get`, `site_balances` and
  `world_status` all answer. A dead link gets 401 `auth_required`. The plain
  `/mcp` lists the 30 public tools.
- The close, on a second copy with only that copy's close moved and one honest
  hold (a bank, four Fold arrays, a Pup):
  - the ship landed at the close on Jezero's first spot;
  - the bank opened at 1.7691 GJ, which became the player's balance. That is
    30% of 5.8968 GJ, plus 0.1 MJ its arrays made in the first seconds;
  - the Pup landed at 4,586 of 15,288 Wh, 30.0%;
  - loading after the close is refused `window_closed`;
  - the Pup drove off the plot and back;
  - the books read answered `pending`, with nothing listed;
  - a restart changed nothing.
- The close with the real holds (`--hold real`, the 9 December check):
  every hold was empty, so 15 ships were recorded empty and nothing landed.
  Integrity was ok. `home --hold real` landed nothing to try either. The
  window's record had no `unreached` and nothing kept for `no_way_out`.
- A landing interrupted on the real server (`tools/landing/rehearse-world.mjs`):
  - The server was `SIGKILL`ed at the moment it wrote the landing record,
    with six test holds. That write is now inside the world's own
    transaction, so the kill left nothing behind: no plot, thing, record or
    window.
  - The next start landed all six ships, with nothing kept aboard. A
    further restart changed nothing.
  - Every landed machine drove off its plot and back, a payment and a gift
    went through, and the economy audit found 0 violations.
  - The six recovery cases (a failure and a kill after the world landed,
    before the record) are `server/test/landing-interrupted.test.js`. The 32
    switch orders are `server/test/landing-switch.test.js`. Both are in the
    suite's count above.
- Three players trading over the grid, on a third copy:
  - The holds were one bank and 60 Fold arrays (iohollow), one bank and
    a fabricator (CenatoPork), and one bank (bia).
  - The grid switch across the close: the server ran with `ADF_GRID=off`
    when the window closed. Both ships landed, each bank at 30% (1.769 GJ).
    A sell offer and a redemption were refused `grid_off`. Restarted with
    the switch unset, everything below was accepted.
  - Through the real routes:
    - iohollow posted a sell offer of surplus (3 GJ at 400 mJ per joule),
      and CenatoPork linked its bank for 2 GJ;
    - CenatoPork posted a buy offer into its bank (1 GJ at 500), and
      iohollow linked its bank to it;
    - CenatoPork posted a second buy offer (400 MJ at 600), and both
      iohollow's and bia's banks linked to it for 200 MJ each: two sellers
      on one order.

    CenatoPork had no title and paid nothing first: a bank purchase at or
    below 900 mJ per joule needs no money.
  - Over a simulated day and night (26 h on the server's own world and
    market wiring, `tools/deploy/grid-run.mjs`):
    - in the first hour the bank-to-bank link delivered its 1 GJ (555.6 MJ
      of title), and both sellers' links on the shared order settled in the
      same hourly batch. That order's receipt paid 266.7 MJ: 133.3 MJ to
      each seller for 222.2 MJ sent each, 400 MJ arrived;
    - the run was killed with `SIGKILL` four hours in, and the audit was
      clean;
    - in the night, iohollow redeemed all it was owed (688.9 MJ) from
      CenatoPork's bank into its own (`redeem`, as `POST /api/redeem`
      does). Asking again returned the same redemption, not a second one;
    - the run was killed an hour into that flow. The redemption had settled
      all 688.9 MJ at par, receipt `par: true`, and the audit was clean;
    - surplus flowed only once the seller's bank was full, in sunlight
      (800 MJ paid for 2 GJ). The sell offer kept its last 1 GJ open.
    - Payments are grouped into hourly invoices: the whole day wrote 6
      ledger rows, one per order and hour that moved power.
  - At the end, the balances were:
    - iohollow 6.697 GJ (title +0.800 GJ);
    - bia 1.680 GJ (title +0.133 GJ);
    - CenatoPork 3.347 GJ (title −0.933 GJ).

    Titles summed to 0 mJ.
    - Meter: 4,244 MJ sent, 3,820 MJ arrived, 424 MJ lost (a tenth), 2,000
      MJ of it sold surplus.
    - The audit was clean before the day, after each kill and at the end.
      The books read: last audit at the sol boundary, verdict `clean`, no
      violations. No `books_errors`, deferred deadlines or stopped links.
  - `ADF_GRID=off` with that sell offer open: on the restart the offer was
    closed and a new buy offer was refused `grid_off`. The books stayed
    clean. On again, a new buy offer was accepted and could be cancelled.
    Balances did not change across either switch.
- From where it lands, a rover reaches its own bank, on every spot and
  facing (`node tools/deploy/rehearse.mjs home`, which runs
  `tools/landing/home-charge.mjs`). A
  first player's hold (a bank, four Fold arrays and a Pup) landed on each of
  Jezero's 53 spots and Korolev's 66 at once, on the real ground. Each Pup
  was told to `charge` from its own bank, then to `discharge` into it.
  - Before the fix (at `ff48bfa`, on the 15:00 UTC backup), 3 of 119
    failed, all east-facing: Jezero spot 2 (iohollow's plot, as council
    round 2 found) and Korolev spots 9 and 33, stopped `no_path` without
    moving.
  - At `8f7f562`, all 119 charged and discharged. By site and facing, Jezero
    has 21 east, 16 north, 8 south and 8 west plots; Korolev has 22 east,
    7 north, 6 south and 31 west.
  - The cause: the Pup landed on the far side of the Starship from the
    bank. The engine's charge drive aims first at a point on the straight
    line to the bank, and on those plots that point lay inside the
    Starship's keep-out (10.8 m from its centre, inside 14.0 m). When no
    straight leg to the other points round the bank passed the ground
    there, the route search went only to that first point, and failed.
  - The layout now lands each machine where its straight line to every bank
    and hopper of its hold passes no keep-out (beside the bank, past it).
    Before a machine is placed, the planner runs the engine's own approach
    from the landing position to each of them: the straight legs, then the
    local route search. If an edge fails, it tries the next edge. On 1 of
    the 53 Jezero spots (spot 6) this changed the plot's facing from north
    to west.
  - Plans of ships already landed are not changed: a landing is laid out
    once.
- A close with one bad ship among good ones, on a fourth copy:
  - Prime's Pup was parked on the first spot. On that copy only, the server
    ran with `ADF_DEV_PLACE=1` to park it.
  - bia's ship, planned for that spot, was refused `landing_occupied`. It
    stayed in transit with its hold.
  - CenatoPork's and iohollow's ships landed on spots 1 and 2.
  - The exhibit kept working, and a restart changed nothing.
- The exhibit:
  - At `8f7f562`, 30 minutes on the real clock: 28 to 33 of the 80 machines
    changed in every ten minutes. Carriers, haulers, excavators, pavers and
    scouts at both sites worked, the same 12 stood stopped by design, and none
    fell under 6%. Both formerly boxed Jezero excavators worked between
    their cut and the road's end. Earlier passes gave 24 to 33.
  - Two sols of `tools/econ/soak.mjs` on the migrated copy passed (1.73
    sols of world time at `8f7f562`), with a random kill, a kill inside a
    meter write and a clean stop.
    - Every audit was clean and exact to the millijoule: 22 in all, each
      checked against the child's own start and against the first boot.
    - No machine slept, stopped for want of charge or ran empty.
    - Both formerly boxed Jezero excavators worked to the end, between their
      cut and the road's end.
    - The worst turn was 78.3 ms.
  - `tools/machines/check.mjs` (a fresh Season 0 world over one sol)
    reports the 4 expected findings, all at Korolev: excavator-3 and
    excavator-4, and graders 1 and 2. All four stand idle; grader-1 is
    reported as `stopped, no_charge` at hour 11.3. Jezero excavator-2's
    longest idle is 30 minutes.
  - Jezero paver-2, which spent about 5% of the earlier soaks stopped
    `no_path` on its way back to its charger, did not stop at all in this
    one. Its stored events mention `no_path` nowhere.
- The client: the new page, and an old page held open since before the deploy,
  both walk the smoke journey against the new server with no console or page
  errors and no failed request.

**Not rehearsed.**

- systemd itself and the real unit;
- the Cloudflare tunnel and Tailscale paths;
- visitors connected during the stop;
- the hourly backup firing during the stop. It would copy the stopped
  database, which is harmless.
- real phones;
- Korolev with a landed player;
- OAuth providers, which are off;
- live's own files, which step 1 checks against `896216f`.
