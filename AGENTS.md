# Ad Futurum: working notes for agents

Read this whole file before you write code. Product intent is in `DESIGN.md`.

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
`docs/API.md`. Until the server agent lands it, only `/api/catalog` and
`/api/designs/validate` exist; code against the contract and degrade
quietly (no error text on screen) when a call fails.

## Your final report
Short: what works (verified how), what does not, files you touched,
anything you need changed outside your paths.
