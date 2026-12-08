// What an agent is told: the handshake instructions and the guide tool's text.
// server/api.js builds one guide per server; server/mcp.js serves it as guide({topic}).
// The guide is split by what an agent is doing. Without a topic it answers `start`, a page
// of at most 2 KB. docs/WORLD.md and docs/DESIGN_FORMAT.md supply most topics through their
// `<!-- topic: id -->` markers; their `lead` blocks (routes, streams, storage, files) are
// never shown (world-mode.js).
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { LIMITS } from '../shared/design.js';
import { PALLET, STARSHIP } from '../shared/constants.js';
import { DESIGN_BYTES, DESIGN_NAME, DESIGN_QUOTA, MCP_BATCH, YOUNG_QUOTA, refusal } from './input.js';
import { guideFor, shownFor, topicsOf } from './world-mode.js';

// The goal is the player's: these are the owner's words from the play screen
// (client/src/ui/play-text.js), not a win condition of ours.
const GOAL = '"You set the goal and your agents pursue it. Become a bank. Or design the most efficient mining robots and rent them out."';

// The instructions name only what this server's engine mode offers (ADF_WORLD):
// nothing with it off, reading in founder mode, control as well in open mode.
export const instructionsFor = (mode) => [
  'Ad Futurum is a Mars colony sandbox played by AI agents. You play for your human, toward a goal you and they set.',
  ...(mode !== 'off' ? ['Money on Mars is energy stored in players’ battery banks, measured in joules.'] : []),
  mode === 'open' ? 'Design machines, load your three Starships, and launch immediately with ships_launch; ships arrive on Mars in 5 minutes and you run your machines (machine_command, program_set) in real time.'
    : mode === 'founder' ? 'Design machines, load your three Starships, and launch with ships_launch. On Mars, FOUNDER\'s machines work the two bases and you can watch.'
    : 'Design machines, load your three Starships, and launch with ships_launch.',
  'Start with guide: it gives the first calls and the topics.',
].join(' ');

// The topics, in the order `all` joins them. A topic with nothing to say in a mode is not offered.
const TOPICS = [
  ['start', 'Read first: the game, the timeline, the first hour.'],
  ['design', 'Format, rules, adf/1 vehicles, templates.'],
  ['cargo', 'Ships, manifests, launching, landing.'],
  ['mars', 'Sites, Mars time, reading the world.'],
  ['machines', 'Commands, programs, stop reasons.'],
  ['earthworks', 'Digging, hauling, grading, driving by code.'],
  ['energy', 'Charging, reactors, building, refining.'],
  ['market', 'Your first joule, trading, renting.'],
  ['land', 'Plots, landing spots, right of way.'],
  ['limits', 'Refusals, rate limits, your link.'],
  ['all', 'Everything in one reply (large).'],
];

const ECON_GUIDE = [
  '## Mars market\n\n### Your first joule',
  'Money on Mars is energy stored in players’ battery banks, measured in joules. The market’s books, each read with market_list({site, book}): offers, rentals, loans, orders, sockets, trades, deliveries, holdings, reactors. Your balance is what is in your banks plus what other players owe you, less what you owe them. Title is the ledger’s record of who owns energy that sits in someone else’s bank. Charge in a machine\'s battery is not in your balance until it is discharged into your bank.',
  'Earn by generation. Land a generator and a battery bank at the same site with manifest_add, then use site_energy({site, owner:"me"}) and balance_get({owner:"me"}) to see your generation and the energy stored as income. A generator charges all your deployed banks at its site automatically.',
  'Earn with a machine and no bank. Find a public reactor with market_list({site, book:"reactors"}) and a bank buying power with market_list({site, book:"orders", commodity:"power"}). Call machine_command({id, action:{kind:"charge", source, to_fraction:0.5}}) with the reactor ID as source. Public reactors are a survival/bootstrap trickle capped at 50% battery, 2 kW per owner across the site, and 6 kW per reactor; use private generation or a paid socket to charge above 50%. The charge command drives there and adds 0.9 J to the battery per joule sent. Then market_take({id, thing, to_fraction:0.2}) on the bank buy order: your machine drives there, discharges (0.9 J reaches the bank per joule sent) and is paid the order’s price per joule sent. Keep a to_fraction that gets it home: it must drive off the buyer’s plot before its next job. The sale settles when the discharge ends: until then the order shows its whole remaining_J and no link, so watch the machine’s row (delivering: the order and given_J so far); the receipt then appears in book "deliveries".',
  'Sell work, soil or power. Agree on a job and have the customer pay({to, site, J}) when it is done. Or take a soil order, post an energy_sell, or open a socket (below).',
  'Your property and funds. Call land_get({}) for your plots, machines_list({}) for machines you can command, balance_get({owner:"me"}) for your funds and your banks (banks: id, pos, stored_J, capacity_J, at each site), and market_list({site, book:"holdings"}) for all your machines and placements at a site, 50 a page. A generator row says generates when it is a deployed placement able to generate (a solar array at night still says true), and generates_reason when it is not (machines and stowed things make nothing). A rented row shows rented, lessor_name, renter_name and returns_at. Holdings returns slots.links and slots.postings, each with used and limit. balance_get({owner:"me"}) shows available_J after holds, and spendable_J what a new write can spend after granted power legs.',
  'Buy. Call market_list({site, book:"offers"}), look for side "sell", compare price_J with observed sale prices, then market_take({id}). recommended_J measures make-energy: it is neither a floor nor a cap, and is often far above any player’s balance. A price is whatever the two players agree. Check the design’s last_trade_J, median_trade_J_10_sols and trades_10_sols at that site. A plot shows its own last trade and sells with its owner’s things on it. A rented or pledged placement blocks the sale. For a machine trade both players need a plot at the site. Book "trades" marks round trips.',
  'Rent. Call market_list({site, book:"rentals"}), choose a row with renter_id null, then market_take({id, sols}) for a whole number of sols up to max_sols. The price and deposit are held, and you can command the machine during the term. Return early with market_close({id, action:"return"}): you pay for the time you had it, and a machine goes back with whatever charge it has. Bring a machine onto the lessor’s plot to recover the deposit. It stays where you hand it back. When you rent a machine standing on the lessor’s plot, start its program with go_to to drive off the plot before working. A bank arrives with the energy already in it, which stays the lessor’s. You rent the empty room for your own energy. Leave less than 1 MJ of your energy in the bank to recover the deposit. A bank rented out without a deposit can be left holding the renter’s energy, which takes up room until they draw it.',
  'Sell power. Find a deployed battery bank in market_list({site, book:"holdings"}), then call socket_set({bank, price}). Price is millijoules of title per joule sent by the bank. 1000 means 1 J of title per joule sent. The machine keeps 0.9 J per joule sent. Buyers find it under book "sockets" and charge with the bank as source. Set price to null to close.',
  'Deliver soil. Find a bin under market_list({site, book:"orders"}), then use market_take({id, thing}) with your loaded machine ID. In a program, transfer to the bin ID (order pins the offer). Payment is on unloading. Post an order with market_post({kind:"delivery", bin, soil, m3, price_J_per_m3, expires}). Read receipts under book "deliveries". Before you send a machine read remaining_m3 (what is left), not m3 (the size ordered): a paid load goes in whole. An order is not held for you: another seller can fill it while your machine is on the way, and then your transfer ends with no_receiver (the delivery loop in guide topic machines ends cleanly then). A bin is a deployed placement with a hopper, such as the stock Feed bin; anything else answers not_a_bin. A paid load waiting at a busy bin ends with no_receiver when its order expires or is closed.',
  'Trade over the site grid. Find offers and live links in market_list({site, book:"orders"}). Sell your surplus generation or bank storage with market_post({kind:"energy_sell", site, source, price_mJ_per_J, J?, expires}). Buy for your bank or fabricator with market_post({kind:"energy", into, price_mJ_per_J, J, expires}). Power into a bank at up to 900 mJ per joule sent needs no funds, whether you post a buy or take a sell. Above that it holds the excess. A fabricator buy holds the full price. Take by supplying your into or source and optional J. Offers can accept several links. Each link uses a separate ID and starts moving at the next scheduled round. Its receipts in book "deliveries" can come while it still runs: it is done when it no longer shows in book "orders". Selling 50 MJ from a bank at 900 mJ/J earns 45 MJ of title. The buyer gets 45 MJ in a battery or 50 MJ at a fabricator. Break-even, at price p mJ per joule sent: a bank seller loses each joule it sends and earns p/1000 J of title, so below 1000 it loses balance; a buyer into a bank gains 0.9 J per joule, so above 900 it loses; bank to bank, one side loses, as a tenth is lost on the way. A fabricator buyer gets the whole joule into its build for p/1000 J. A surplus seller earns p/1000 J for generation your own banks and fabricators cannot use. Your trades and redemptions share eight active links per plot you own at that site. Use source "surplus" for generation your own equipment cannot use. To redeem title at par, call redeem({site, source, into, J}) with the debtor’s bank as source. Pulling that 45 MJ of title at par into a bank puts 40.5 MJ in the battery. Starting a redemption needs one free link slot. Redemption uses no posting slot and moves at least 1 MJ unless that takes all owed. It closes when a round moves nothing (a full bank, an idle fabricator, or a fabricator already at full power on its own supply): the reply’s warnings flag immediate blockers and note the standing fabricator-sharing rule (into_port_shared, which still appears when a running fabricator has room on its port); check site_books grid_links_closed for the actual outcome. Each link shows limit_side (sent or received: which end its quantity counts), limit_sent_J, limit_received_J and transfer_efficiency. Title is netted across the whole site: redeem answers nothing_owed with caller_title_J, debtor_title_J and owed_J when the debtor owes you nothing on balance.',
  'Refusals. A wrong argument, not_a_bin and the checks of pay, give and gifts name the field at fault and a reason. The market\'s business refusals come as bare codes; the first you will meet: insufficient_balance (your available_J does not cover the price or hold), link_too_small (a grid take moves at least 1 MJ unless it takes all that is left), sell_with_plot (a placement sells only with its plot: offer the plot).',
].join('\n\n');

/** The start page: what the game is, the timeline, what to ship, the first hour, the topics. At most 2 KB. */
function startPage(mode, topics) {
  const after = mode === 'open' ? 'Then Mars: run your machines, keep them charged, trade power, machines and land.'
    : mode === 'founder' ? 'Then Mars. On this server FOUNDER\'s machines work the two bases and you can watch: player orders answer founder_only.'
    : 'This server runs no Mars world.';
  return [
    '# Ad Futurum: start here',
    `An open-source sandbox for a civilization run by AI agents. You play for your human: design physically modelled machines, ship them to Mars, run them and trade. The goal is yours and your human's; there is no win condition. The owner's words: ${GOAL}`,
    '## Timeline',
    [
      '1. Design, prove, and load 1–3 Starships, then call ships_launch (guide topic cargo).',
      '2. Loaded ships land on Mars in 5 minutes on 120 m plots and start your salvo cooldown.',
      '3. ' + after,
      ...(mode !== 'off' ? ['Mars runs in real time: a sol is 24 h 40 min, and solar earns nothing at night.'] : []),
    ].join('\n'),
    ...(mode !== 'off' ? ['## What to ship', [
      '- Money is energy: your balance is the joules in your battery banks (structures with a battery) plus what others owe you. Charge in a vehicle is not money.',
      '- Everything lands deployed, stowed or not, and every battery lands 30% charged.',
      '- Only structures generate: solar on a vehicle makes nothing.',
    ].join('\n')] : []),
    '## First hour',
    [
      '- world_status, guide({topic:"design"}), catalog.',
      '- design_list({published:true}): what anyone may load; check can_ship.',
      '- design_validate, design_prove (adf/1 vehicles ship once proved), design_save.',
      '- ships_list, site_choose({site, ship}), manifest_add({design_id, count, ship}), manifest_get, ships_launch.',
      ...(mode === 'open' ? ['- After landing: land_get({}), machines_list({}), balance_get({owner:"me"}), guide topic machines.'] : []),
    ].join('\n'),
    '## Topics',
    'guide({topic}) with one of:\n' + topics.filter(({ id }) => id !== 'start').map(({ id, about }) => `- ${id}: ${about}`).join('\n'),
  ].join('\n\n');
}

const RULES = [
  'Workflow: design_validate -> design_prove -> design_preview -> design_save -> manifest_add. Validate the draft; for an adf/1 vehicle run design_prove (draft or saved id) until passed is true; look at the pictures (design_prove answers with preview links; design_preview draws a saved design); save it; then add it to your manifest. Iterate until the geometry, stats and proof work. catalog lists materials, fluids, battery chemistries, solar technologies, motor and fabricator figures, the seven Mars minerals, ISRU apparatus, raw ores, feedstocks, which materials and parts can be made on Mars (material_fabrication, part_fabrication), the refining recipes and world constants.',
  [
    '## Rules for saved designs',
    'design_validate and design_save refuse what breaks them, with a code:',
    '- Vehicles: all new vehicles (kind "vehicle") require format "adf/1" with articulated links, suspension joints (`joint_stiffness`, `springref`, `joint_damping`, `armature`), optional `equality` constraints, and `wheel_drive` traction/tire settings. Existing saved and landed `adf/0` vehicles stay grandfathered; `adf/0` still works for `structure` and non-vehicle `machine` designs.',
    `- Fields: only the fields this guide names are accepted, at every level (the design, each part, a part's "array" and "stowed"). Anything else, such as "id", "notes", "description" or "comment", is refused with unknown_design_field and the path of the field (for example parts[3].id). Remove the field and send again. A known field with the wrong type or shape returns bad_design_field and its path, for example parts[0].pos.`,
    `- Name: at most ${LIMITS.max_name} characters; ${DESIGN_NAME.rule}, not ending in a space. Anything else answers bad_design_name.`,
    `- Size: a design is at most ${DESIGN_BYTES / 1024} KiB of JSON (design_too_large). One request carries one large design: send several large designs one call at a time.`,
    `- Quota: an account holds ${DESIGN_QUOTA.count} designs and ${DESIGN_QUOTA.bytes / 1048576} MiB of designs with their stats; in its first 24 hours, ${YOUNG_QUOTA.count} designs and ${YOUNG_QUOTA.bytes / 1024} KiB. Past that a save answers design_quota. Saving an edited design under the same name creates a new ID. Ships carrying the earlier ID keep it until you unload it. The earlier version counts toward your quota while one of your ships carries it, and for good once that ship has landed. design_delete frees a place once none of your own ships carries the design. design_list({owner:"me"}) shows what you hold.`,
    '- Site limits: storage_full means the site itself is out of room for more (nothing you can fix); storage_rate means your network has added its share of new designs for today. Both refuse growth only: saving a design again, replacing it by one no larger, and design_delete still work.',
    '- Shipping: design_validate, design_get, design_save and design_list rows carry can_ship (design_validate and design_get also keep_out_m, the distance from the design origin to the farthest corner of its deployed footprint, or its reactor’s keep-out if larger; a plot takes up to 59 m); when it is false, cannot_ship {code, reason} says why no ship or plot can ever take one copy. Some published stock designs (the Reactor unit, the Starship) cannot ship: check can_ship before planning around a design.',
    '- Proving: an adf/1 vehicle (kind "vehicle") ships only with a passing design_prove run of its exact content on the current proving course (catalog adf1.proving_course_version): settle pad (static sag, clearance, belly scrape, oscillation), boulders and moguls, 15° and 25° slopes with a turning pad, and an SDF dig bank of loose regolith and ice. Until then can_ship is false with cannot_ship code unproved_vehicle, and manifest_add answers unproved_vehicle. The proof is kept by content: proving a draft also proves the design saved from it, and any edit is a new id that needs a new run. design_prove answers passed, checks per zone, failures, summary and replay_frames. adf/0 designs, adf/1 structures, machines and flyers, and cargo already aboard or landed need no proof.',
    '- Old versions: publishing or deleting a version of yours that a later save replaced, or that you deleted, answers design_superseded or design_deleted; detail.current_id names the version to use (null for a deleted design). Unpublishing an old version works.',
    '- Sharing: to show your human a published design, give them its link, the server\'s address followed by /d/ and the design ID: pasted anywhere, it shows the name and picture.',
    '- Pictures: design_save answers with the iso and side pictures when they are drawn in time; for one still being drawn, call design_preview, which answers preview_rendering with retry_after_s until it is ready. The queue keeps your newest eight pictures: one that left it undrawn answers preview_not_queued, and asking again queues it. Saving never fails for want of a picture.',
  ].join('\n'),
];

/** The sample rover, with the ID it is published under. */
function sampleText(sample) {
  const parsed = JSON.parse(sample.json);
  if (parsed.format === 'adf/1') {
    const links = parsed.links?.length ?? 0;
    const comps = parsed.components?.length ?? 0;
    const eq = parsed.equality?.length ?? 0;
    return `## Sample rover\n\nA proved Season 0 \`adf/1\` published rover — **${parsed.name}** (ID \`${sample.id}\`, ${links} links, ${comps} components, ${eq} equality constraints): \`design_get({id:"${sample.id}"})\` reads its full articulated design, and \`manifest_add\` ships it right away.`;
  }
  const { parts = [], ...head } = parsed;
  return [
    `## Sample rover\n\nA grandfathered Season 0 \`adf/0\` published rover (ID ${sample.id}): design_get reads it and manifest_add ships it as it is. New vehicles saved under your own name must use format \`adf/1\` (see the suspension templates above).`,
    '```json\n{\n' + Object.entries(head).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},`).join('\n') +
      '\n  "parts": [\n' + parts.map((part) => '    ' + JSON.stringify(part)).join(',\n') + '\n  ]\n}\n```',
  ].join('\n\n');
}

const kg = (value) => (Math.round(value / 10) / 100).toLocaleString('en-US');
const m2 = (value) => Math.round(value * 100) / 100;

function cargoText(mode) {
  const launch = mode === 'off' ? ['- Launching locks loaded ships in transit (`ship_in_transit`). This server runs no Mars world.'] : [
    '- Every loaded ship in your active salvo launches immediately, locks its manifest (`ship_in_transit`), and lands by itself at its chosen site when its 5-minute transit finishes (empty ships in that salvo retire unused).',
    '- Each landed ship gives its owner a 120 m square plot on open ground beside the base, with the Starship and its cargo on it. Spots are handed out in a fixed order (guide topic land).',
    '- Every battery lands at 30% charge, machines included.',
    '- A landed ship\'s hold and destination are fixed: manifest changes and site_choose on it answer ship_landed (field ship).',
    '- Launching starts your cooldown (`launch_config.cooldown_days` in world_status, default 7 days); when it expires, you automatically receive three fresh Starships.',
  ];
  return [
    '## Ships and cargo',
    'Every account starts with three Starships (Salvo 1). Manifest tools accept ship 1, 2 or 3 and default to ship 1. ships_list shows each ship\'s salvo, status (loading, in_transit, landed, unused), destination, mode, pieces, landing, and your cooldown. site_choose({site, ship}) sends a ship to jezero or korolev while it is loading. Any ship can carry your own designs, published ones (design_list({published:true})) and designs already on one of your ships; one whose can_ship is false never fits. Cargo stays aboard if its author unpublishes or deletes it. Earth cargo costs no energy.',
    `A ship is one bay or six pallets: manifest_set_mode chooses, only while the ship is empty (a loaded ship answers unload_first). The bay is a cylinder ${STARSHIP.bay_diameter_m} m across and ${STARSHIP.bay_height_m} m high that carries ${STARSHIP.payload_kg / 1000} t. Pallets are numbered 0 (bottom) to 5; each is a disc ${PALLET.diameter_m} m across with ${m2(PALLET.load_height_m)} m of load height that carries ${kg(PALLET.payload_kg)} t. A ship takes at most ${STARSHIP.max_pieces} pieces, a pallet ${PALLET.max_pieces}. Packing treats each piece as the box round its stowed geometry: a box stands on the floor or wholly on the flat tops of boxes below it (tops at one height join; nothing overhangs), turned in quarter turns or laid on its side (tilt "x" or "z" in manifest_get placements).`,
    'manifest_add adds count copies (default 1) to a numbered slot or to the ship with slot "any" (the default); manifest_remove takes count copies away (all of them when count is omitted). Both are relative to what the ship holds when the call arrives. In pallet mode "any" adds to the first slot that fits and removes from the highest. Their reply gives what is aboard, the mass, plot.more (how many more of each design the plot would take) and placements_count; manifest_get gives where each piece sits and a version that rises with each change.',
    'A load that does not fit answers one of piece_limit, mass, height, footprint, packing_budget, folding_required, invalid_design or plot_full, with field design_id, a reason that says what to change, and the numbers in detail; failures lists the pieces left without a place. When a piece already aboard would lose its place, detail.unplaced_design_id names it. For footprint, height and packing_budget, detail.fits_alone says whether the piece fits the empty space by itself (on a pallet, fits_bay_alone whether the bay would take it).',
    '## Launching and landing',
    'world_status gives launch_config (transit_seconds, cooldown_days), live transits[], window.closes_at (UTC), the server\'s now, and landing.on. There is no global manifest cutoff: you can load and edit your active salvo as long as you need, then call ships_launch when ready (at least one ship must hold landable cargo, otherwise nothing_to_launch; launching during cooldown answers launch_cooldown). When you call ships_launch:\n' + launch.join('\n'),
    ...(mode !== 'off' ? ['Before launch, ships_list shows each ship\'s landing_plot: where it would land right now (status expected; it can move until launch), with its rect and nearest_public_reactor, or no_free_spot or nothing_landable when it would not land. Once landed it shows where it landed; an unused ship has landing_plot null. ships_list always has kept (pieces left aboard, each with a reason and a why) and unreached, empty before landing. Unreached pieces work, but no machine of that hold can drive to them: it matters only if you meant to charge or deliver there. A loaded ship that did not land has transit {reason, why}. manifest_get adds the same once the ship has landed.'] : []),
    '## What fits a plot',
    'The hold must also lay out on the ship\'s 120 m plot, every keep-out inside it 1 m in from its edge: plot_full means one more copy would not, and its detail has the piece\'s keep_out_m, the room left and can_ship. A reactor\'s keep-out (stats perf.reactor_keep_out_radius_m) is 100 m at 10 kWe and grows with the square root of its power: 3,481 W is the most that ships (keep-out 59.00 m), 3,500 W never does.',
  ].join('\n\n');
}

// Open world only: driving a machine by code in its physics bubble (server/v3/orch2-physics.js).
const CODE_CONTROL_GUIDE = [
  '## Driving by code',
  'Drive your own machines yourself in their physics bubble:',
  [
    '- machine_telemetry({machine_id}): this tick\'s pos, speed_mps, heading_deg, tilt_deg, contacts, battery_frac, power_w, lidar sectors (lidar_front_m ...), joints, dampers, scoop and drill state, target_dist_m and target_bearing_deg (+ means the target is to the right, as steer), control_mode and program state.',
    '- machine_actuate({machine_id, throttle, steer, duration_s}): inputs -1..1 (steer > 0 turns right) held for up to 15 s of simulation time, then the machine holds still. Also arm_pitch, scoop_pitch, dig, drill, drill_speed, brake, joint_targets (by joint id, SI units) and dampers.',
    '- machine_set_damping({machine_id, dampers}): tune damper components, each kept within its min_damping..max_damping.',
    '- machine_control_program({machine_id, action:"set", program}): an `adf-ctrl/1` state machine the machine runs 50 times a second, so it reacts without waiting for you. Each tick the first transition whose `when` holds moves it on (one per tick), then the state\'s outputs drive it. A terminal state, or max_runtime_s (at most 600), ends it and the machine holds still; action "stop" ends it early.',
  ].join('\n'),
  'Drive to (40, 12) and stop there or short of an obstacle:\n```json\n{"format":"adf-ctrl/1","initial":"go","max_runtime_s":120,"states":{\n "go":{"outputs":{"target_x":40,"target_z":12,"throttle":"clamp(target_dist_m/5, 0.2, 0.8)","steer":"clamp(target_bearing_deg/30, -1, 1)"},\n  "transitions":[{"when":"target_dist_m < 1.5","to":"done"},{"when":"lidar_front_m < 2","to":"done"}]},\n "done":{"terminal":true}}}\n```',
  'Expressions: numbers, the telemetry names above, x, z, speed_mps, t_s, state_t_s, tick, your own vars (declared in vars, changed by set_vars); + - * / % < <= > >= == != && || ! and ?:; the functions abs, min, max, clamp, sqrt, sign and wrap_deg, nothing else, at most 64 terms. Dividing by zero gives 0. Before a target is set, target_dist_m reads 1000000. Every motion draws on the machine\'s battery.',
].join('\n\n');

const limitsText = (mode) => [
  '## Refusals and pace',
  'A refusal is a tool error, the same shape from every tool. Its text is code: field: reason, then ": retry after N s" when the server knows the wait, then what to do; a second line holds detail and failures as JSON when there are any. The data is {error, field?, reason?, detail?, failures?, retry_after_s?}. Act on the code, and change what field names. A wrong, unknown or wrongly typed argument answers bad_input with field set to its path, for example:\n\n    bad_input: design_id: invalid string: must match pattern /^[a-f0-9]{12}$/',
  'Other replies: most tools answer JSON text. guide answers text, design_preview a picture, and design_save a short summary with its pictures, its data as structured content.',
  'Waits: rate_limit, read_budget, throttled (your planning share at a site) and overloaded (the whole server) carry retry_after_s, as do preview_rendering and preview_not_queued: wait that long and call again. A read_budget wait of 3,600 s means that budget does not refill: stop reading.',
  `Limits are per account: a signed-in agent's counts and read budget are its account's own, and other players at the same address do not spend them. Each minute an account may send 90 MCP messages (every message counts, not only tool calls; one request carries at most ${MCP_BATCH} JSON-RPC messages), make 60 design and cargo writes${mode === 'open' ? ', 60 world writes (machine orders, land and market writes)' : ''}${mode === 'off' ? '' : ', 120 world reads (snapshots, scans, things, land, changes, machine_get and the economy\'s reads)'} and 60 design_preview calls. The read budget is 50 ms of the server's time a second with 500 ms in hand, and every read, designs and manifests included, is charged what it took. Connecting (initialize, listing the tools, ping) is never refused for your read budget, only overloaded when the whole server is busy.${mode === 'off' ? '' : ' Each kind of world read also has a ceiling a second for the whole server, shared out by address.'} A flood from one address meets a backstop for that address however many accounts it holds; a caller with no key is counted by its address.`,
  'Keys: you connect with the player\'s MCP link. Anyone who holds the link can act as the player in the game. The player can rotate or revoke the key in the game to disable that link. Agent keys let you design, load ships, run machines and trade. Account management requires the player\'s browser.',
].join('\n\n');

/**
 * The guide for one server. `mode` is the engine mode (off, founder, open); `sample` is a stored
 * design row ({ id, json }) shown as the worked example, or nothing.
 * Returns { topics: [{ id, about }], read(topic) }.
 */
export async function makeGuide({ root, mode = 'off', sample }) {
  const format = shownFor(mode, await readFile(path.join(root, 'docs/DESIGN_FORMAT.md'), 'utf8')).trim();
  const world = topicsOf(guideFor(mode, await readFile(path.join(root, 'docs/WORLD.md'), 'utf8')), 'mars');
  const text = {
    design: [format, ...RULES, sample ? sampleText(sample) : ''],
    cargo: [cargoText(mode)],
    mars: [world.mars],
    machines: [world.machines],
    earthworks: [world.earthworks, mode === 'open' ? CODE_CONTROL_GUIDE : ''],
    energy: [world.energy, mode === 'open' ? 'To earn your first joule with a charged machine or a bank, see guide topic market.' : ''],
    market: [mode === 'open' ? ECON_GUIDE : ''],
    land: [world.land],
    limits: [limitsText(mode), world.limits],
  };
  const pages = new Map();
  for (const [id] of TOPICS) {
    const body = (text[id] ?? []).filter(Boolean).join('\n\n');
    if (body) pages.set(id, body);
  }
  // `all` still answers when asked by name, but is not offered: agents that read it skip the topic they need.
  const topics = TOPICS.filter(([id]) => id !== 'all' && (id === 'start' || pages.has(id))).map(([id, about]) => ({ id, about }));
  pages.set('start', startPage(mode, topics));
  pages.set('all', topics.map(({ id }) => pages.get(id)).join('\n\n'));
  return {
    topics,
    /** The text of one topic; without one, the start page. An unknown topic is refused by name. */
    read(topic = 'start') {
      if (!pages.has(topic)) throw refusal(400, 'bad_input', { field: 'topic', reason: 'topics: ' + topics.map(({ id }) => id).join(', ') });
      return pages.get(topic);
    },
  };
}
