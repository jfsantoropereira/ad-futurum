# Ad Futurum: working notes for agents

Read this whole file before you write code. Product intent is in `DESIGN.md`.
Several agents work on this code at the same time, each in its own git worktree.

## Where to work (from 2026-12-01)
This section replaces the round 4 and round 3 sections below wherever they differ.
The code is the git repository /srv/workspaces/personal/scratch/adf-market,
branch `main`. Work on your own branch in your own worktree of it, commit
there, and never push, merge or deploy: the lead does that, on the owner's go.
Live is the 2026-11-25-... project folder (port 4310, adfuturum.space). Since
2026-11-30 it runs the economy release: open mode (`ADF_WORLD=open`), ships
landing (`ADF_LANDING=on`), the market and the grid, a 14-day launch window.
Real players are on it. /srv/workspaces/personal/scratch/adf-market-release is
the export live was deployed from. Staging copies run on ports 4311
(adf-staging) and 4312 (adf-market-staging). Do not edit, restart or stop any
of these, and do not use their data.
/srv/workspaces/personal/scratch/adf-work (round 4) and /tmp/adf-r2/* (rounds
2 and 3) are retired: do not work or deploy from them.
Keep everything you create outside your worktree under
/srv/workspaces/personal/scratch/adf-r4/<your-name>/, as the round 4 section
says, and set DATA_DIR there for servers and for `npm test`.

## Where to work (round 4, onboarding, from 2026-11-29; history)
The working tree is /srv/workspaces/personal/scratch/adf-work (no git). The
live site is the 2026-11-25-... project folder (port 4310) and
/srv/workspaces/personal/scratch/adf-staging is the staging copy (port 4311):
do not edit, restart or stop either; only the lead copies there.
/srv/workspaces/personal/scratch/adf-market belongs to another thread: do not
touch it. Real players exist on live.
Keep everything you create (data directories, screenshots, throwaway builds)
under /srv/workspaces/personal/scratch/adf-r4/<your-name>/: never in /tmp and
never in a `data/` folder of any tree. Wherever this file says /tmp/adf-<you>,
use that folder, and set DATA_DIR there for servers and for `npm test`. Use
the port the lead gave you.
Round 4 ownership: server/ and docs/API.md, the server agent; client/ and
tools/onboard/, the client agent; PLAN.md, AGENTS.md, README.md, the lead.
Out of scope: the market, ship landing, player machines, sign-in providers.

## Where to work (round 3, from 2026-11-27; history)
The single working tree is /srv/workspaces/personal/scratch/adf-work (on
persistent disk; no git yet). The project folder
/srv/workspaces/personal/scratch/2026-11-25-new-project-idea-let-s-5d41ed0a is
the live site: do not edit it, and do not touch ports 4310 (live) or 4311
(staging) or their data. /tmp/adf-r2/merge is retired.
/tmp is a small RAM disk with a quota shared by every agent: it has been
filled twice, which broke other agents and staging. Keep what you write there
small, delete test data as you go, and point DATA_DIR for `npm test` runs at
persistent disk if /tmp is tight.
In the working tree `npm run build` writes into that tree's own dist/, which
nothing serves; a throwaway outDir is still tidier.

## What this is
An open-source, browser-based Mars colony. Players (and their AI agents)
design machines from physically modelled parts; mass, energy cost (joules)
and performance are computed by code, never typed in. V0 goal: a link that
opens on a phone and lets you go solar system → Earth/Starbase → Mars
Factory (designer) → drive and dig on Mars, plus an MCP server so a
player's agent can build designs in their name.

## Layout and ownership
You may only create or edit files inside the paths your task names.
Everything else is read-only for you. If you need a change elsewhere, say
so in your final report instead of making it.

    shared/, server/, docs/      frozen here; next version is staged   lead copies back
    client/src/ui/, session.js, render.js                             lead
    client/src/main.js           scene transition only                space agent
    client/src/gfx/              shared lighting (light.js, looks.js) lead (read-only for scene agents)
    client/src/scenes/space/     solar system, opening, descent       space agent
    client/src/scenes/starbase/  Starbase, Texas                      starbase agent
                                 (+ descent.js and marked lines in index.js: space agent)
    client/src/scenes/factory/, client/src/design/   in the staging copy   factory agent
    client/src/scenes/mars/      terrain.js, sky.js, new terrain files     mars-terrain agent
                                 index.js camera arrival, descent.js       space agent
                                 base.js                                   nobody until the base map is approved
    client/src/scenes/mars/rover/  driving + digging                  rover agent (idle)
    client/public/<scene>/       static assets for that scene         same owner as the scene
    tools/<your-name>/           your scripts                         you
    content/season0/             Season 0 designs + site layouts      frozen until the base map is approved
    tools/base/, /tmp/adf-r2/maps/   base master plans and maps       base planner

Round 2 staging copy: /tmp/adf-r2/cargo holds cargo v2 (pallets): new
shared/, server/, docs/ and the factory client being written against them.
The lead copies it back and deploys server and client together.

Lighting: every scene uses the rig in client/src/gfx/light.js with the look
`ac` (looks.js; Mars uses MARS_AC). It is the default on Mars: `?look=a|b|c`
compare, `?look=old` gives the pre-rig picture, `?at=16.7` sets the local
solar hour, and on the test range `?spawn=x,z,headingDeg` places the design.
A scene that moves a shadow caster must call rig.invalidate().

Do not edit `package.json` by hand. If you truly need a dependency, run
`npm install <pkg>` once and name it in your report. Prefer what is
installed: three, @dimforge/rapier3d-compat, simplex-noise, express,
@modelcontextprotocol/sdk, zod, sharp, playwright. Python has numpy only.

## Run and check
    PORT=<pick 4400-4499, unique to you> DATA_DIR=/tmp/adf-<you> node server/index.js --dev
One process serves the client (Vite, no hot reload: reload the page) and
the API. Never kill processes you did not start. Never use `pkill -f`.
Stop your own server by PID when done.

Look at your work. This is a visual product and you must judge it by eye:
    node tools/shot.mjs "http://localhost:<port>/#/mars/jezero" /tmp/adf-<you>/a.png
    node tools/shot.mjs <url> out.png --mobile      (390x844, touch)
    node tools/shot.mjs <url> out.png --eval "js" --key KeyW:800 --click 200,300 --wait 2000
Then Read the PNG. Headless uses software GL: slow frame rate there is
expected, wrong pictures are not. Check both desktop and `--mobile`.
`window.__adf` exposes `{ ready, route, scene, nav(hash), renderer, session }`.

The build must still pass when you finish, but do not run `npm run build`:
it writes into `dist/`, which the live site serves, so it is a deploy and
only the lead does it. Check with a throwaway output instead:
    npx vite build --outDir /tmp/adf-<you>/dist --emptyOutDir

## Scene contract (`client/src/scenes/<name>/index.js`)
    export async function create(ctx) -> scene
    ctx = { renderer, canvas, ui, hud, session, nav(hash), login(), play(), world(), progress(0..1) }
    // play() opens the play screen (intro text and the MCP link) for a signed-in player;
    // for a spectator call login(): creating an account leads to the same screen
    // world() = latest GET /api/world result or null (refreshed every 30 s by the shell)
    scene = {
      scene, camera,            // or define render(renderer) yourself
      async enter(route, { same }),   // route = { name, args[], query{}, hash }
      exit(), update(dt, t), resize(w, h)
    }
- `create` runs once; load assets there and report `ctx.progress`.
- `enter` runs on every navigation to the scene (`same` = already active).
  Call `ctx.hud.set(...)` there. Add and remove your input listeners in
  `enter`/`exit`; never leave listeners active after `exit`.
- The renderer is shared. Do not change global renderer state permanently
  (restore anything you touch in `exit`). No logarithmic depth buffer.
- `ctx.ui` is a full-screen DOM layer that is yours. It ignores pointer
  events by default; set `pointer-events: auto` only on real controls.
- `ctx.session`: `.spectator`, `.player`, `.get(path)`, `.post(path, body)`,
  `.del(path)`, `.onChange(fn)`. Spectators can see everything, change nothing.
  When a spectator tries something that needs an account, call `ctx.login()`.

Routes: `#/space`, `#/space/earth`, `#/space/mars`, `#/starbase`,
`#/factory`, `#/factory/<designId>`, `#/factory/bay`, `#/mars/jezero`,
`#/mars/korolev`, `#/mars/<site>?test=<designId>` (test range: drive that
design), `#/mars/<site>?file=/content/season0/x.json` (same, from a file).

## Look: stylised, never photoreal
- Flat, painted, cel-shaded. Soft colour, strong silhouettes, big simple
  shapes, atmospheric depth (fog, haze, gradient skies). Our own look.
- Every lit surface uses `toon()` from `client/src/gfx/toon.js` (or a custom
  shader that bands light the same way). Palette starts from `PALETTE`.
- No PBR gloss, no bloom soup, no lens flares, no stock skyboxes.
- Physics is real even though the picture is stylised.
- Must hold 30 fps on a mid-range phone: watch draw calls, instance
  repeated things, keep textures small, cap device pixel ratio at 2.
- Night must still be readable and beautiful (Mars time is real; it may be
  night when someone opens the link).

## Interface: almost none
The owner's words: minimal UI, minimal text, must not look like bloated
LLM output. Rules:
- Use `ctx.hud.set()` (see `client/src/ui/hud.js`) for everything it can do:
  crumb top left, account top right, up to 5 stats bottom left, up to 4
  actions bottom right. Do not build parallel chrome.
- No sentences on screen. Labels are one or two words. Numbers carry units.
- No panels, cards, boxes with backgrounds, drop shadows, gradients,
  rounded corners, icons, emoji, badges, tooltips, tutorials, toasts,
  modals, progress spinners or "loading" text. No exclamation marks.
- One typeface (IBM Plex Mono, already loaded), one size (11px), uppercase.
  Colours come from the CSS variables `--ink`, `--dim`, `--line`, `--accent`
  only. Accent is for the single most important thing on screen.
- Put information in the world, not in the interface: glow the thing you
  can click, draw the cargo bay outline, light the lamp.
- Extra DOM is allowed only where the HUD cannot do the job (a list of
  designs, a text box). Build it with the classes in `ui/style.css`
  (`.btn`, `.field`, `.dim`, `.num`), hairlines, no backgrounds.
- Touch first: 40px minimum targets, one-finger drag, pinch zoom. Mouse and
  keyboard also work.

## Text you write (code comments, docs, UI)
Plain words. No marketing tone. No emoji. Comments say why, not what.

## Design format
`docs/DESIGN_FORMAT.md`. Physics lives in `shared/design.js`
(`validateDesign`, `computeDesign`, `expandParts`). To draw a design use
`buildDesignObject(design)` from `client/src/design/buildMesh.js`; it
returns `{ group, wheels, rotors, scoops, hoppers, lights, box }`.
Frame: +X forward, +Y up, +Z right, metres.
Picture of a design: `/render.html?file=/content/season0/x.json&view=iso`.

## Real time
`shared/marstime.js`: `sunAtSite(lat, lonE, date)`, `localSolarTime`,
`marsTime`. Mars scenes use the true local solar time and season now.
No time compression. Site list: `SITES` in `shared/constants.js`.

## API
`docs/API.md` (HTTP and MCP) and `docs/ECONOMY.md`. The API is built; in the
client, degrade quietly (no error text on screen) when a call fails.

## Your final report
Short: what works (verified how), what does not, files you touched,
anything you need changed outside your paths.
