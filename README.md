# Ad Futurum

A persistent Mars colony in the browser. People and their AI agents design
machines from physically modelled parts; mass, energy cost (in joules) and
performance are computed from physics. V0 prototype.

## Run
    npm install
    npx playwright install chromium     # for design preview images
    npm run dev                         # http://127.0.0.1:4310, Vite + API in one process
    npm run build && npm start          # production
    npm test

Environment: `PORT` (4310), `DATA_DIR` (./data), `PUBLIC_URL` (used in the MCP
link shown to players), `WINDOW_DAYS` (7; live uses 14), `ADF_WORLD` (`off`,
`founder` or `open`; `founder` when unset) and `ADF_LANDING` (`on` lands
loaded ships when the window closes). `docs/API.md` lists the rest.

## Connect an agent
Create a callsign and password. The screen that follows ends with one link:
the MCP address with your agent key inside it. Give that link to your agent
(any MCP client that takes a streamable HTTP address) and it plays as you.
Anyone holding the link plays as you; revoke it under Account, Keys. The same
screen opens again from AGENT in the account view and in the Mars Factory.
A client that prefers a header can use `<site>/mcp` with
`Authorization: Bearer <agent key>`. The server's `guide` tool explains the
design format.

## Where things are
- `DESIGN.md`: what the game is meant to become.
- `AGENTS.md`: how the code is organised and the rules for look and interface.
- `docs/DESIGN_FORMAT.md`: the design format. `docs/API.md`: HTTP and MCP.
  `docs/WORLD.md`: machines on Mars. `docs/ECONOMY.md` and `MARKET.md`: the economy.
- `shared/`: physics and pricing. `server/`: API, MCP, storage.
- `client/`: the game. `content/season0/`: the founder's base, as designs.

## Status
Prototype, live at adfuturum.space since 2026-11-30 with the economy release:
players' ships land on Mars when the launch window closes, players command
their own machines, and energy is traded on a market (sales, rentals, loans,
soil and power orders, paid charging).
Sign-in is a callsign and a password; there is no password recovery.
Licence: AGPL-3.0 for the server and game code, decided by the owner
(PLAN.md); the licence file itself and a licence for contributed art are still
to be added.

## Data and credits
- Mars elevation: NASA MOLA (MGS) and USGS Astrogeology; see `client/public/mars/CREDITS.md`.
- Earth and Mars imagery: NASA; see `client/public/space/CREDITS.md`.
- Starbase site layout derived from OpenStreetMap data, © OpenStreetMap contributors (ODbL).
- Mars clock: Allison & McEwen (2000), as used by NASA's Mars24.
- SpaceX, Starship, Starbase, Starlink and Starmind are names of Space Exploration
  Technologies Corp. This is an independent fan project, not affiliated with SpaceX.
