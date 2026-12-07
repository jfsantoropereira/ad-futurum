# Ad Futurum: played check of every essential mechanic (round 3)

Tested 2026-11-27, 17:24 to 18:06 UTC (14:24 to 15:06 BRT). Staging (127.0.0.1:4311; its code is identical to live per `diff -rq` of server, shared, client/src, content) for every played journey. Live (4310) was used for look-only checks: three spectator page loads and its log. Phone portrait 390x844 with touch unless marked desktop. Test account on staging: `mech9dv5v` (password account, 1 ship). Scripts: `scripts/`. Screenshots: `shots/` (named by step). Key screens: `CONTACT-SHEET.png`.

## Table

| # | Mechanic | Result | What happened | Evidence | Likely cause if not working |
|---|---|---|---|---|---|
| 1a | Arrival screen, no account | works | `/` shows stars and the sign-in form (Callsign, Password 10+, Enter / Create / Spectate, "No recovery"). | shots/01a-arrival-login.png | |
| 1b | Opening and framing | works | After Spectate the camera eases from the inner system to a frame with Earth top-left and Mars bottom-left. Labels can be tapped. | 01b-opening-*.png, 01c-opening-settled.png | |
| 1c | Spectating everything | works | Space, Starbase, Factory (Founder and All lists, Test, Ship), both bases and the test range all open without an account. LOAD, Agent and Paste-Save ask for sign-in. | 04a, 04c, 06j, 07a | |
| 2a | Pick Earth, pick Mars | works | Tapping the label flies to the globe. Starbase glows on Earth, and Jezero and Korolev on Mars. | 02a-earth.png, 02c-mars.png | Minor: the KOROLEV label sits on the white ice cap and is hard to read (02c, 10a). |
| 2b | Drop to a site | works | Jezero and Korolev descents end at the base with true local time (Jezero 02:42, Korolev 08:34). | 02d, 02f | |
| 2c | HUD back, browser back/forward | works | Back from Earth goes to SOL, and back from a site goes to the Mars globe. Browser back, back and forward walk site → Mars → SOL → Mars. | log of j2 (hashes), 02b, 02e, 02g | |
| 2d | Reload on every route | works | `#/space`, `/space/earth`, `/space/mars`, `/starbase`, `/factory`, `/mars/jezero`, `/mars/korolev`: each reload reaches ready. Mars takes 28–44 s on software GL. | 02r-reload-*.png | |
| 3a | Starbase: look around | works | One-finger drag turns the view and pinch zooms; controls respond (feel not judged). The countdown T-6D shows under the crumb. | 03b, 03c, 03d | Minor: the frame 3 s into the descent has a flat grey upper half (03a-descent-3s). Possibly a transition frame. Not checked further. |
| 3b | Reach the Mars Factory | partly | Tapping the hall opens `#/factory`. The only cue is a thin orange outline on one building: no label and no HUD action. A stranger may not find it. Tapping other buildings does nothing. | 03b (outline at about 140,430), 03e | Design choice in scenes/starbase/index.js:207 (tap on factory.hit only). |
| 4a | Design lists: Founder / All / Mine | works | Founder lists 45, All lists 48 (founder + my agent's published design), and Mine lists only my own. Mine is hidden for spectators. | 04a, 04b, j9d log | Minor: right after sign-up the Mine tab shows the founder Pup, because the selected design is always kept in the list (index.js:637). |
| 4b | Open a design | works | Picks it onto the stand and the URL becomes `#/factory/<id>`. Mass, cost, speed, range and battery are shown. | 04a, 04i | |
| 4c | Make or change a design by hand | partly | The only way is **Paste**: a JSON text box. Bad JSON says `JSON L1`. Good JSON previews live, with mass and joules computed (Pup with a 2x battery: 340 kg, 54.5 GJ, 30.6 kWh), and Save puts it in Mine. Nothing can be edited on a phone except by typing JSON. The "describe it" generator for people without an agent (DESIGN.md 9.1) is not built. | 04f, 04g, 04h, 04i | Missing feature, not a bug. |
| 4d | Pallet / Bay envelope toggle | works | Draws the 8 m pallet cylinder or the full bay round the design. Stats switch to MASS x / 15.4 t (or 100 t), HEIGHT and WIDTH. | 04j, 04k | |
| 4e | What sticks out | works | A 10 m beam shows its ends in accent, cut at the cylinder wall, with WIDTH 10.0 m. LOAD is no longer the primary button. | 04l-beam-pallet-sticks-out.png | |
| 4f | Save | works | Paste → Save → appears in Mine and is selected. A same-name save by the agent replaces it. | 04i, 04m | |
| 4g | Publish from the browser | missing | There is no Publish or Unpublish anywhere in the client (`grep -r publish client/src` finds only list reads). Only MCP `design_publish` publishes. | grep result; j9 log | Not built in scenes/factory/index.js. |
| 4h | Readability of the factory list | partly | Once signed in, the camera shows the bright hall opening behind the list. FOUNDER/ALL, PASTE, AGENT, PALLET/BAY and the back arrow are pale on pale. | 04e, 04i (top), 05c | Hall backdrop vs the 11 px dim text (scenes/factory/hall.js / look.js; not confirmed which). |
| 5a | Ship view, full bay | works | SHIP → bay cylinder with "0 pcs", stats SHIP 0 kg / 100 t and PIECES 0/240. LOAD adds one copy per tap, with the tag and stats updated. Server manifest matches. | 05a, 05b; j5 log `mf` lines | |
| 5b | Mass limit refusal | works | A 70.7 t block loads once in the bay. The second tap returns 409 and the button says **MASS** for 2 s. On pallets the block is refused with **Mass**. | 05c-block2-refused.png; j5b `block refusal labels ["...","Mass"]` | |
| 5c | Envelope refusal | works | A 10 m beam on pallets is refused with **Height**. In the bay it loads standing upright. | j5b `beam refusal labels [...,"Height"]`, 05d | |
| 5d | Piece caps | works (API) | 51 on one pallet gives `piece_limit` and 241 on the ship gives `piece_limit` for every slot. The UI maps it to "Full". Not reached by tapping (240 taps). | j5b log | |
| 5e | Remove | works | Tap a packed piece → crumb shows its name → REMOVE → gone (71.6 t → 71.3 t). | 05e, 05f | |
| 5f | Pallets mode | works | With the ship empty, PALLETS switches to six decks (92.5 t). Tap a deck to choose "Pallet 1" and it slides out. LOAD goes to that pallet. With cargo the mode button is hidden, and the API says `unload_first`. | 05h, 05i, 05j | |
| 5g | HUD layout in ship view on a phone | broken (cosmetic) | At 390 px the stats column "SHIP 0 kg / 100 t" runs under the PALLETS / FULL BAY / REMOVE button. The text overlaps the button. | 05a, 05e, 05h | ui/style.css:44-45: `.bl` and `.br` are both absolute with no width limit. |
| 5h | Choose the site | works | Jezero / Korolev switch in ship view, and `GET /api/ships` shows `site: korolev`. | 05g; j5 log | |
| 5i | Second ship | missing (known) | A password account has one ship. `manifest?ship=2` gives 404 `no_ship`, and MCP gives `no_ship`. OAuth is not built. | j5b, j9 logs | |
| 6a | Create password account | works | From a spectator LOAD tap: form → Create → signed in, HUD shows the callsign, the form closes, and Mine appears. Errors: taken → "Taken", short → "Short", `founder` → "Taken". | 04d; j6b log | |
| 6b | Session across reload and a second tab | works | A reload keeps the account. A second tab opens signed in. | j6 log `reload signed in`, `tab2` | |
| 6c | Sign out, sign in again | works | Sign out → "Sign in", local storage emptied, old session gives 401. Sign in with the callsign in upper case works. | 06g, 06i; j6 log | |
| 6d | Wrong password | works | Status says **Wrong**. | 06h-wrong-password.png | |
| 6e | Agent key create, copy MCP config | works | Agent opens with a key made on first open (`adfk_…Ib94`). Copy writes `claude mcp add --transport http adfuturum <PUBLIC_URL>/mcp --header "Authorization: Bearer adfk_…"` to the clipboard and the button reads "Copied". | 06a, 06b; logs/mcp-command.txt | Gap: only a Claude Code command. No JSON form for Codex or other clients, and the screen says nothing about what was copied. |
| 6f | Revoke an agent key | works | Agent → Keys → pick → Revoke. The key leaves the list and gets 401 at once. The account view also lists keys with Revoke. | 06c, 06d, 06f; `revoked key /api/me status 401` | |
| 6g | Sign-out revokes the key you gave your agent | broken (trap) | The key copied into an MCP client stopped working (401) after signing out on the phone. A player who signs out of the browser silently disconnects their agent. Documented in API.md, but a player cannot see it. | `copied key after sign-out: 401` | client/src/session.js:229 (logout revokes the device key). |
| 6h | Legacy key claim | not tested | Old callsign sign-up is gone (410). Reproducing it needs a hand-made DB row. | | |
| 7a | Test range, founder design, touch | works | Factory → Sprout → TEST → `#/mars/jezero?test=…`. The left-half stick drives up to 7.4 km/h. DIG on → LOAD 11–32 kg → DUMP → 0 kg. Right-half drag orbits. Back returns to `#/factory/<id>`. | 07a–07e; j7 log | |
| 7b | Test range, own design | works | Mech Rover (my paste) → TEST → `?test=edd177014f8c`, drives at 7.1 km/h. | 07f, 07g | |
| 7c | Roll over and RIGHT | works | A top-heavy design of mine tipped on a turn. RIGHT appeared with COST 7.54 Wh, the tap righted it, and charge went from 100.0% to 99.8%. | 07h, 07i, 07j | |
| 7d | Battery | works | CHARGE shown (kWh for rovers, % for small ones) and drawn down by driving and digging (19.656 → 19.654 kWh). POWER reads 301–810 W under load. | j7, j7k logs | |
| 7e | Keyboard and mouse (desktop) | works | W/S drive (1.1 km/h at 1280x800 software GL), Space toggles dig, E dumps, and mouse drag and wheel orbit. The dug trench and dump pile were not visible on screen at this frame rate (not judged). | 07k–07n | |
| 8a | Bases, founder machines visibly working | partly (known stalls) | Lit bases and moving Swift/Carrier/Handler. Followed machines were idle: Jezero Mule "LOADING" stayed for 15 s (its segment is a 1 h `load`). Korolev Badger stayed "WAITING" (receiver). 7 pavers and a cable layer are idle at Jezero. | 08d, 08e; snapshot listing (21 machines, 8 idle, 3 `waiting receiver`) | Known: 13 stalled per tools/machines/check.mjs; pavers. Not re-run (it writes large files and /tmp was full). |
| 8b | Tap a machine to follow | works | A tap on a machine at the quarry follows it, with the name and state bottom-left ("MULE LOADING", "BADGER WAITING"). | 08d-jezero-follow.png, 08d-korolev-follow.png | |
| 8c | Ground they change | works | The Korolev quarry shows a cut ring and berm that the founder machines dug. | 08d-korolev-follow.png | |
| 8d | Place tour and markers | works | LANDING → PAVERS → QUARRY → REACTORS → SOLAR → BASE on both sites, each with a BASE shortcut. | 08b-*-tour-*.png | Minor: QUARRY at Jezero at night is a dark, near-empty frame (08b-jezero-tour-quarry). |
| 8e | Day and night (`?at=`) | works | Jezero 12:00 bright, 18:18 dusk with lamps, Korolev 23:00 night with lamps. All readable. | 08f, 08g, 08h | |
| 8f | Machine feed while touring | partly | Each tour hop re-reads the region and reopens the event stream: 35 reopened streams in one tour. Under a shared address the reads hit 429 (`/events` and `/snapshot?kind=machine`), and the client then parks for 30 s with no machine updates. | logs/j8-korolev.log (`[http 429]`) | scenes/mars/machines.js:569-570 (re-read on every recentre); RETRY_MS 30 s (machines.js:74). Mobile carriers share addresses, so this can happen live. |
| 9a | MCP connect, list tools | works | SDK client over streamable HTTP with an agent key: 21 tools (guide, catalog, design_*, ships_list, manifest_*, site_choose, world_status, site_snapshot, site_changes, machine_get, terrain_scan, site_things, land_get). | j9 log | |
| 9b | Materials and parts, validate | works | `catalog` returns materials and so on. `design_validate` returns full stats. | j9 log | |
| 9c | Save, preview, publish | works | `design_save` → "Agent Hauler 9dv5v (f7535cafef60), 308 kg, 52.1 GJ" plus 2 images. `design_preview` → PNG. `design_publish` → published:true. | 09a, 09b; j9 log | |
| 9d | Add to ship, choose site | works | `manifest_add` → version 13. `site_choose` → jezero. Ship 2 → `no_ship`. | j9 log | |
| 9e | Read the world | works | `site_things`, `machine_get`, `terrain_scan` (heights + regolith), `land_get`, `site_changes` all answer. | j9c log | Minor: MCP `site_snapshot` refuses `kind:"machine"` (HTTP accepts it), so an agent cannot list a whole base's machines in one call. `machine_get` describes ids "from machines_list", which founder mode does not offer. `world_status` has no presence. |
| 9f | Agent's design in the browser, same account | works | With the factory open, an MCP save arrives live: the list adds "Agent Live okq4", selects it and shows it on the stand. The ship shows the agent-loaded cargo. | 09c, 09d | |
| 9g | Command machines over MCP | missing (known) | `machines_list` and `machine_command` are not offered (founder mode). | j9 log | Known. |
| 10a | Presence satellites | partly | `/api/world` presence counts work (viewers 1, agents 1 right after an MCP call). On a phone the satellites are 2–3 px dashes round Mars, and a Starmind satellite cannot be told from a Starlink one. | 10a-presence-mars.png; curl output | |
| 10b | Launch countdown | works | Starbase crumb shows `T-6D 12:57`. Not shown in space or the factory. | 02r-reload-starbase.png | Staging's window row was changed by someone during the test (closes 12-04 → 12-11). Live closes 2026-12-10 01:21 UTC. |
| 10c | Share link for a design | partly | `#/factory/<id>` opens for a spectator and shows the design with its owner. `/api/designs/<id>/preview.png?w=1200&h=630` gives a 30 kB PNG in 0.2 s. A posted link shows no image on X: index.html has only a fixed og:title and og:description, and hash routes are invisible to crawlers. | 10c-share-preview-iso.png, 10d-share-link-spectator.png | client/index.html:8 (static og tags, no og:image, no per-design page). |
| 10d | Share link for a ship | missing | No ship route or ship preview exists. | grep of client routes | Not built. |

Console and server logs: no page errors on any journey. The only console errors are the expected 4xx from refusals (409, 401 for wrong password and revoked keys), aborted event streams on navigation, and the 429s in 8f. The live log since the 16:00 UTC deploy is clean. The staging log has 54 `world scheduler: Error: disk I/O error` lines (storage.js:78, from world.js:1209) between 17:22:57 and 17:23:05 UTC, just before testing began. At 18:05 UTC this session hit EDQUOT on /tmp (the admin user's quota was full, while tmpfs still had 6 GB free). Staging keeps its data in /tmp/adf-r2/staging-data3, so the same quota likely caused those errors. Live data is under /srv and is not affected.

## Blockers for "a stranger can play the whole launch-week loop on a phone: arrive, sign up, design, load a ship, watch Mars"

1. **Design on a phone without an agent is effectively impossible.** The only hand path is typing design JSON into Paste. There is no editor and no "describe it" generator. A stranger can load founder or published designs but cannot make their own unless they bring an MCP agent, which needs a desktop.
2. **No Publish (and no share card) from the browser.** A player cannot publish what they made, and a posted design link shows no picture on X. That breaks the "share your design / your ship" step of the X launch (DESIGN.md 9b). Ship share is not built at all.
3. **Finding the Factory.** The Starbase → Factory step depends on spotting a thin orange outline and tapping it. Nothing says "Factory". Not a hard block, but it is the one step a stranger is likely to miss.
4. **Signing out disconnects your agent** (session.js:229) without telling the player. This matters for the agent path rather than the phone path.
5. **Watching Mars is fine, but the machines you tap are often idle** (known stalls). Under a shared mobile IP the machine feed can be refused (429) and freeze for 30 s, because it reopens streams on every camera hop.

Not blockers but worth fixing: the HUD stats overlapping the action button in ship view at 390 px (style.css:44-45), the pale factory list over the bright hall opening, and the Korolev label on the ice cap.

## Not tested
- Real phone, real iOS Safari and the X in-app browser (headless Chromium with touch emulation only). Frame rate on a real GPU.
- Legacy key claim (cannot make a legacy account any more without editing the database).
- OAuth providers and the second ship (not built).
- Piece cap reached by tapping (checked through the API).
- The visible trench and dump pile on the test range (software GL too slow on desktop; only LOAD numbers seen on the phone).
- `tools/machines/check.mjs` was not re-run: it writes large files and /tmp was over quota. The stall is confirmed from live snapshot states instead.
