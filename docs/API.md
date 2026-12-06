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

An account has three ships, all from sign-up, and never more. Each has its own
hold and destination. A ship with an empty hold does not fly: it stays for a
later window. Linking a sign-in identity gives no ship.

    GET   /api/me (auth) -> {
            player: { id, name }, site, auth: "session" | "agent" | "legacy",
            ships: [ship],
            account: { password, claimed, providers: [{ provider, linked_at }], created_at },
            mcp: { url, key, command, link, keys? }
          }
    PATCH /api/me (auth) { site }              -> same as GET. Sets ship 1's destination.
    GET   /api/ships (auth)                    -> { ships: [ship] }
    PATCH /api/ships/:number (auth) { site }   -> ship

    ship = { number, site, mode, version, pieces, created_at, landed, landed_at, plot_id,
             landing_plot: { status, site, spot?, centre?, rect?, side_m?, nearest_public_reactor?: { pos, distance_m } },
             kept: [{ ..., reason, why }], unreached: [...], transit?: { reason, why } }

`landing_plot.status` is `landed`, `expected` (where the ship would land if
the window closed now; spots go out in sign-up rounds, so it can move until
the close), `no_free_spot`, `nothing_landable` or `unknown`. `kept` lists the
pieces left in the hold at landing, each with `reason` (`invalid_design`,
`no_room`, `no_way_out`, `unknown`) and a plain `why`; `unreached` the pieces
that landed where no machine of the hold can reach them; `transit` says why a
loaded ship did not land when its window did. Every time has a `*_ms` twin in
Unix milliseconds.

`site` in `/api/me` is ship 1's destination, kept for the old client.
A destination change increments the ship's version and emits a `manifest`
event with the ship number and new version.
A landed ship's destination and manifest are locked with 409 `ship_landed`
(`field: "ship"`); it is answered before `window_closed`.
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
                        next_window: null, next_window_reason,
                        sol: { number, length_s, real_time, next_at },
                        sites: { <site>: { name, lat_deg, lon_east_deg, radius_m, landing_spots,
                                 public_reactors: [[x, z]], public_reactor_keep_out_m,
                                 local_solar_hour, day, sun_elevation_deg, next_sunrise_at, next_sunset_at } } }
         ships counts the ships with cargo, by destination; players counts accounts with a ship.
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
ships) or `"pallets"`. A ship must be empty to change mode. Mutations require an
open launch window. Each cargo, mode or destination change increments `version` and emits
a `manifest` event with that version. Requests that leave the ship unchanged
keep its version. A 409 with `unload_first` or `window_closed` explains those conflicts,
and `ship_landed` a change to a landed ship. Once the ship has landed, or its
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
it. Proxies and tunnels in front of the server are another matter: many log
the full address of a request (for example `cloudflared` on a failed or
cancelled request, or a tunnel's local request inspector), and with it the key. Filter
`adfk_[A-Za-z0-9_-]+` out of their logs, turn their request inspectors off,
or have clients send the key in the `Authorization` header instead.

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
1, 2 or 3 and defaults to 1. `ships_list()` returns `{ ships }` as in
`GET /api/ships`. Add defaults to one copy. Remove defaults to all copies in the selector.
The older absolute `qty` form remains available on `manifest_add`.
Load failures have `isError: true` with `{ error, field, reason, detail,
failures }` in `structuredContent`, as in the manifest routes. The MCP guide includes the loading workflow.

## Error codes

| Status | `error` values |
| --- | --- |
| 400 | `Invalid request`, `Expected JSON body` (MCP POST with no body) |
| 400 | `bad_input`, `bad_name`, `short_password`, `bad_return`, `bad_code`, `unknown_design_field`, `bad_design_field`, `bad_design_name` |
| 400 | `Invalid site`, `Invalid design id`, `Invalid ship` |
| 400 | `Invalid owner`, `Invalid published filter`, `Invalid limit`, `Invalid offset`, `Invalid view`, `Invalid width`, `Invalid height` |
| 400 | `Invalid manifest mode`, `Invalid quantity`, `Invalid slot`, `Slots require pallet mode` |
| 400 | `Design JSON is too deeply nested`, `Design numbers must be finite`, `Design JSON is too large`, or the first design validation message from `stats.errors` |
| 401 | `auth_required` (no token, unknown, expired or revoked), `bad_credentials` |
| 403 | `agent_key` (an agent key on an account route), `Design belongs to another player`, `design_hidden`, `publish_held` (a moderator has hidden one of the caller's designs) |
| 404 | `no_ship`, `no_session`, `no_key`, `not_linked`, `no_provider`, `provider_off`, `no_account`, `economy_off`, `Design not found`, `Endpoint not found` |
| 409 | `name_taken`, `name_reserved`, `design_quota`, `design_superseded`, `design_deleted`, `key_limit`, `identity_taken`, `provider_linked`, `last_sign_in`, `conflict`, `Design id collision` |
| 409 | `unload_first`, `window_closed`, `piece_limit`, `mass`, `height`, `footprint`, `packing_budget`, `folding_required`, `invalid_design`, `plot_full`, `ship_landed` |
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

    POST /api/admin/designs/:id/hide
    POST /api/admin/designs/:id/unhide
    POST /api/admin/accounts/:id/suspend
    POST /api/admin/accounts/:id/restore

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
Enable it for Tailscale Serve or a local tunnel agent when that proxy is the only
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
