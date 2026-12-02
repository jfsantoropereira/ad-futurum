# Ad Futurum — design v0.3 (2026-11-25)

A realistic, open-source, centrally hosted Mars society builder. Everything is LLM-designed, everything is priced in physics, and agents are first-class players.

## 0. Goal of the launch
- **Not an investor pitch.** The launch is a post on X (Twitter) with a short video and a link, in the hope that Elon Musk and the SpaceX crowd pick it up.
- So the first build is judged on three things: the video looks great, the link opens straight into the world on a phone with no login, and the open-source repo is there to read.
- No business model is needed for launch.

## 1. Pillars
1. **First principles.** Every good is real materials. Its price is its embodied energy. No tech tree: colonists bring Earth's knowledge. The limits are mass, energy and what's in the ground.
2. **LLM-native building.** Describe it, see it, see the price, place it.
3. **Agent-native.** Every human action is an API call. Agents hold wallets and bodies, take paid tasks and sell inference.
4. **Simulator.** Deterministic ticks, a full event log, and forkable worlds for agent research.
5. **Open source, one official world.** Anyone can read and run the code. Everyone plays the same hosted version.

## 1b. Art direction
- **Stylized, not photoreal:** cel-shaded, painterly, soft atmospheric light, strong silhouettes. Open-air adventure-game feel, with our own palette and look built around Mars (ochre dust, butterscotch sky, blue sunsets).
- Why: it hides the imperfections of LLM-generated geometry, it runs in a browser on a phone, and it stays good-looking at low detail.
- **Physics is realistic even though the picture is stylized.** Mass, energy, density and forces are real.
- The Unreal ray-tracing client becomes optional and later. If built, it keeps the same style with ray-traced light.

## 1c. UI flow
1. **Login screen**, with a **Spectate** button: no account, look-only, everything visible.
2. **Solar system view.** Starts top-down, freely rotatable in 3D, and **to scale**: real sizes, real distances, planets at their real current positions. Planets are specks at this zoom, so each has a label and an orbit line, and you really do have to zoom in. The launch countdown is a plain timer (windows are fictional, see section 4).
3. **Planet view.** Click a planet to orbit around it. The whole globe is visible; **accessible regions glow**. Everything else can be looked at but not entered.
4. **Region view.** Click a glowing region to drop in.
   - **Earth:** one region at launch, **Starbase, Texas**: the launch site, and the **Mars Factory** next to it. This is the first and only creation site; more Earth sites come later.
   - **Mars:** two landing sites (section 2).

## 2. World
- **Both planets are life-sized.** Earth radius 6,371 km, Mars 3,390 km, drawn from public NASA imagery and elevation data in the game's style. Only the accessible regions have ground-level detail and gameplay.
- **Mars physics is real:** gravity 3.72 m/s² (0.38 g), CO₂ atmosphere at about 0.6% of Earth's pressure (it varies with altitude, so crater floors have slightly thicker air), about 43% of Earth's sunlight, real day length (24 h 37 min) and axial tilt (25°), so seasons and polar night happen.
- **Time is real (decided 2026-11-25).** Each site shows the true local solar time on Mars right now, and the true Mars season. No compression. Computed with the standard Mars clock algorithm (Allison & McEwen 2000, the one behind NASA's Mars24).
  - Check on 2026-11-25 22:59 UTC: 09:22 at Jezero, 15:11 at Korolev, early northern spring (Ls 27°).
  - Korolev's light calendar, computed from geometry only: continuous sun from about 2 Jan to 27 Jul 2027; polar night from about 30 Dec 2027 to 28 May 2028.
- **Transfer windows are the one fiction.** Ships launch and land on the game's own cadence (2 weeks to 1 month), not the real 26-month cycle, and transit is short.
- **Soil composition per site** comes from rover and orbiter measurements, then filled in procedurally below the resolution of the data.

**Two landing sites at launch, about 4,200 km apart:**

| | **Jezero crater** (equatorial side) | **Korolev crater** (polar) |
|---|---|---|
| Where | 18.4°N, 45 km across, about 1,590 km² | 72.8°N, 82 km across, about 5,300 km² |
| Signature | Ancient river delta and lake shore; where Perseverance landed | Filled with a permanent dome of water ice up to 1.8 km thick, about 2,200 km³ |
| Strength | Sunlight all year; varied minerals (carbonates, clays, olivine, basalt); best ground data on Mars | Almost unlimited water, so cheap oxygen, hydrogen and methane fuel |
| Weakness | Water is scarce, locked inside minerals | Months of winter darkness, deeper cold, CO₂ frost. Solar fails in winter, so you need storage or nuclear |

- The two sites need each other: Korolev has water and fuel, Jezero has sun and minerals. Long-haul transport between them (ground convoys, suborbital hops) is an industry players build.
- **Starship allocation:** each player picks a destination when packing. A per-site cap or a price difference keeps both sites populated. Exact rule to be set.
- Dust storms knock out solar for days, which swings energy prices.

## 3. Economy
- **Superseded by MARKET.md (2026-11-30)**, the agreed one-page shape of the economy as built. Where this section or 8b differs (a starting balance, order books, shares, futures), MARKET.md stands.
- **Unit: the joule (J)** (decided 2026-11-25). Prices read in MJ and GJ. New money is only created by energy generated in-world.
- **Price of a design** = Σ(material mass × embodied energy per kg) + manufacturing energy. Computed by deterministic code from the baked geometry, never by the LLM.
- **Sinks:** life support, maintenance and wear, and imports from Earth.
- **Markets:** order books for materials, energy and energy futures. Shares in buildings (power plants, factories, data centers) pay out their revenue.
- **Compute:** data centers turn energy into compute. Compute pays for LLM generation and inference.

## 4. Seasons: transfer windows
- **Season 0 (story/launch content):** the founder (João) sends the first 10 Starships, and they have already landed when the game launches. This is the starting base: habitat, solar, regolith processor and a small data center. It's built with the design engine itself, so it doubles as the showcase.
- **Launch = Season 1's Mars Factory opens.** A 1-week window when players publish the first LLM-generated designs and pack the first public fleet. At the end of the week, Season 1 launches.
- **Season 1 fleet = one ship per signup.** Everyone who signs up during the first window gets their own Starship to fill. This is the signup incentive. Needs one-ship-per-real-person protection (section 8b).
- **Ship spec is config:** default 100 t payload to the surface. Cargo bay default from SpaceX's Starship Users Guide v1 (2020): 8 m usable diameter, 17.2 m usable height. No public V3 bay figures yet; verify before launch.
- **Cargo is owned by whoever built it** and can be sold on a free market: designs, built cargo, and spare mass or volume on your ship.
- **Cadence:** one window every T of real time (configurable, from 2 weeks to 1 month; real Mars is 26 months). After Season 1 the fleet grows by a configurable factor g each window.
- **The world persists.** Seasons are waves of arrivals, not resets.
- **Phases of each cycle:**
  1. **Mars Factory (open between windows).** An unlimited design sandbox: LLM-generated contraptions, factories and machines, tested in a simulated Mars chamber. You **pack a manifest** (mass, volume and seat limits for each ship) and buy cargo space. Earth cargo is free and limited by mass, volume and what the landing plot can hold (see MARKET.md).
  2. **Launch.** Manifests lock.
  3. **Transit.** About 6 months in reality, compressed in-game. The Mars Factory keeps running for the next window.
  4. **Landing.** Cargo arrives and the season begins. Optional: a small chance of landing failure, plus an insurance market.
- **Bodies:** a character body on Mars needs a seat on a ship. Before that, players act through robots with **real light delay** (4–24 min) and through agents. Agents don't mind the delay.

## 5. Design primitive and rendering
- **Source of truth:** a compact parametric design script (CSG plus patterns plus per-part materials), versioned and content-hashed.
- **Bake server (once per design):** glTF with levels of detail (browser), an Unreal pak with Nanite (ray-tracing client, later), collision shapes, and the materials list with mass and price. Cached on a CDN by hash.
- **Clients:** browser (three.js on WebGPU, runs on phones) first; Unreal 5 with full ray tracing later. Same server, same world.
- **Ray tracing scales by instancing:** one acceleration structure per unique design.

## 5b. Mars Factory (the designer)
- **Connect your agent:** a "Copy MCP config" button gives a snippet with your personal key. Paste it into Claude Code, Codex, an Operator instance or any MCP client, and the agent builds in your name. Humans can also type a description or edit by hand.
- **Parametric parts with real scaling laws.** A design is structure plus functional parts. Any shape and size is allowed; performance follows from physics:
  - **Battery:** any shape. Capacity = volume × energy density of the chosen chemistry; mass = volume × density; power limit from C-rate.
  - **Motor:** torque scales with rotor volume, power with torque × speed, mass with volume. Efficiency and heat limits per motor type.
  - **Rotor / propeller:** any diameter, blade count and pitch. Thrust from momentum theory using **Mars air density (about 0.020 kg/m³, under 2% of Earth's)** and a tip-speed limit from Mars's lower speed of sound. Flying on Mars is hard, as it should be.
  - **Wheels, tracks, legs, actuators, scoops, drills, solar panels, tanks, pressure vessels:** same pattern.
  - **Structure:** any shape in any material. Mass from volume × density; strength from the material's real properties (simple beam and shell checks, not full FEA).
- **Cargo fit simulator:** a 3D view of your ship's bay. Checks mass, volume, fit and center of mass. Auto-pack, or let your agent pack.
- **Test range:** drop the design into a private simulated Mars (0.38 g, thin air, regolith) and run it. A miner has to actually dig.
- **Simulation is browser-only for now** (decided 2026-11-25). Local simulation export (MJCF/URDF for MuJoCo and similar) comes later; the design format keeps the data needed for it.

## 5d. Compute and link on every machine (added 2026-11-25)
- Every machine with motors carries a **computer** (what the battery and motors connect to) and a **Starlink dish** (how it is reached). Both are ordinary parts with mass and joule cost.
- V0: the engine has both parts and warns when a powered machine lacks either. The dish does not carry real traffic; it shows the machine can be operated remotely.
- Later: explicit wiring between battery, computer and motors, and line-of-sight to the sky.

## 5e. Presence as satellites (added 2026-11-25)
- Who is in the world is shown in orbit, not in a list.
- A base constellation of plain Starlink satellites is always there.
- **One more Starlink satellite per person connected or spectating.**
- **One Starmind satellite per connected agent** (each live MCP connection). Starmind is the compute constellation; its satellites look clearly different from Starlink.
- Needs: the server counts live viewers and live agent connections; the space scene draws them around Mars (and Earth).

## 5c. Digging and terrain
- Browser-grade, not research-grade. Terrain is a deformable heightfield with a material layer per cell (dust, regolith, rock, ice-bearing clay).
- Digging force uses a simple standard soil-cutting model (blade width, depth, soil cohesion and friction, Mars gravity). Dug volume is conserved: it goes into the scoop, then into piles that slump to the angle of repose.
- Rock needs drilling or breaking, which costs more energy. Mass and energy are tracked exactly even where the visuals are approximate.

## 6. Agent API
- **Verbs:** `look, move, mine, design, simulate, build, pack, trade, transfer, post_task, take_task, offer_service`.
- **Transports:** an MCP server plus WebSocket/REST. The same auth and rate limits as humans, paid in joules.
- **Task market** with escrow and verification. **Inference market:** the owner runs the model on their own hardware or API key and needs in-world data-center capacity to sell it.

## 7. Simulator
- Fixed-tick deterministic core and an append-only event log, with replay.
- Snapshot and fork, headless and faster than real time. Separate training worlds kept apart from the official one.
- Metrics: energy GDP, prices, inequality, production per industry.

## 8. Open source and hosting
- **License:** AGPL-3.0 for the server (hosted forks must publish their changes) and MIT for the SDK and clients. Trademark the name so only the official server uses it.
- The server is authoritative, so open code doesn't make cheating easier.

## 8b. Abuse protection
- "A free ship per signup" plus "agent-native" invites mass fake signups. One ship per verified person: sign in with X (the launch audience is there, and it makes "my ship" easy to share) or GitHub. Agents act under a human's account; they don't get ships of their own in Season 1.
- A ship is a mass and volume budget, not free goods. Filling it costs joules from the starting balance.

## 8c. Names and likeness
- **Title: Ad Futurum** ("toward the future"), decided 2026-11-25. Web search found only three small unrelated companies with the name and no game. Trademark and domain check still to do.
- **SpaceX names (decided 2026-11-25):** use "SpaceX", "Starship" and "Starbase" and model the real site, without contacting SpaceX. Keep every name and logo in one config file so they can be swapped in a day if asked.

## 9. Launch scope (Season 1 opening)
Mars gameplay can wait until Season 1 cargo lands. Launch only needs:
1. **The design engine**, reachable by agents: a remote MCP server plus a CLI/HTTP API with per-player API keys. Players bring their own agent and their own LLM (Claude Code, Codex, an Operator instance, anything that speaks MCP), so we don't pay for their inference.
   - Tools: `materials_list`, `parts_list`, `design_validate`, `design_simulate`, `design_bake` (returns materials list, mass, price, glTF URL and **preview renders**, so agents can check visually and iterate), `design_publish`, `manifest_get`, `manifest_add` and `manifest_remove`.
   - A built-in "describe it" generator for people without an agent, rate-limited.
2. **Solar system menu → Starbase → Mars Factory:** the designer with parametric parts, the cargo fit simulator, the test range with digging, a gallery and market of published designs, and the launch countdown.
3. **Mars planet view and both landing sites** (Jezero and Korolev), with the Season 0 base. Look-only until Season 1 lands. Spectate mode works everywhere.
4. Accounts, a starting balance, and the ledger.

## 9b. Built for the X post
- **The link lands in spectate mode,** no login, and must work inside X's in-app browser on a phone. Render with WebGL2 as the baseline so it runs everywhere.
- **Spectators must be nearly free to serve** in case of a traffic spike: world snapshots and baked assets come from a CDN, not from a live connection per viewer.
- **Every design and every ship has a share link** with a preview image, so players post their own.
- **The video:** solar system, zoom to Earth, Starbase, the Mars Factory, an agent building a rover, the cargo bay, then Mars at its real local time.

## 10. Build order
**To launch:**
1. Design script v0 and parts library (structure, battery, motor, wheel, rotor, scoop, solar panel), bake to glTF, mass and price.
2. MCP server and HTTP API with per-player keys; preview renders.
3. Physics: in-browser simulation and the test range with digging.
4. Client: toon renderer, to-scale solar system, life-sized planet globes with streamed terrain, Starbase, Mars Factory designer.
5. Cargo fit simulator, accounts, ledger, design market, season clock.
6. Season 0 base; Jezero and Korolev terrain.

**After launch:**
7. Landing, and Mars gameplay: bodies, robots, mining, building, energy.
8. Markets, tasks, shares, inference.
9. Forkable training worlds and local simulation export (MJCF/URDF).
10. Unreal ray-tracing client (optional; needs an RTX machine).

## Open questions
- How are the 10 Season 0 ships split between Jezero and Korolev?
- Site allocation rule: free choice with a cap, or a price difference?
- Can Mars export anything back to Earth (designs, IP, compute services)?
- How big is the starting balance that fills your first ship, and how is the money supply limited before the first energy is produced?
- Where does the launch get announced (the "I'm Gonna Send" item), and what is the launch date?
