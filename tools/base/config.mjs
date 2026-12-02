// Season 0 v2 master plan: the inputs. Every count here is a choice; every
// number that follows from it is computed in budget.mjs and works.mjs.
// Values marked EST are physical estimates with the reasoning beside them.

export const SEASON0 = {
  // The one date to change: when the founder fleet landed. The game opened
  // on 26 November 2026; the fleet came down about 120 sols before. Works and
  // power are computed from the landing on, with the real sun at each site.
  landing_utc: '2026-07-25T00:00:00Z',
  opening_utc: '2026-11-26T00:00:00Z',
  // How far past the opening the programme is carried on.
  after_sols: 240,
  ships: 20,
  // Kept for the round-1 plan scripts (budget.mjs, works.mjs): launch day and sols scanned.
  launch_utc: '2027-03-01T00:00:00Z',
  sols_default: 120,
  sols_scan: [60, 120, 240],
};

// Physical estimates used by the budget and works programme.
export const EST = {
  // Propellant: CO2 + 2 H2O -> CH4 + 2 O2 needs 55.5 MJ per kg CH4 (HHV).
  // At ~70% electrolysis and Sabatier efficiency plus CO2 capture and
  // liquefaction, ~25 kWh per kg CH4 (EST).
  prop_kWh_per_kg_CH4: 25,   // round-1 scripts only; works2.mjs works it out from the plant modules (below)
  water_per_CH4: 2.25,        // kg H2O per kg CH4, stoichiometric
  O2_per_CH4: 4.0,            // kg O2 per kg CH4, stoichiometric
  // Water from regolith. Jezero: hydrated delta clays give ~2.5 wt% water
  // heated to ~300 C with heat recovery, ~0.4 MJ per kg of feed (EST; MSL SAM
  // saw 1.5-3 wt% in Gale soils). Korolev: ice-cemented ground of the moat,
  // ~30 wt% ice as at Phoenix's site (EST), ~0.25 MJ per kg of feed to warm and melt.
  water: {
    jezero: { wt: 0.025, MJ_per_kg_feed: 0.4 },
    // v2: the quarry ground off the dome is dust and regolith (terrain.js); ice-cemented
    // ground cannot be cut by a blade in the engine (shared/sim/soil.js). Taken as
    // 3 wt% water (adsorbed, hydrated and pore ice in the top metre), 0.35 MJ/kg (EST).
    korolev: { wt: 0.03, MJ_per_kg_feed: 0.35 },
  },
  // Sintering: the game's own figure for sintered regolith, 3 MJ/kg embodied
  // x 1.2 manufacturing = 3.6 MJ/kg, the same number that prices the landing
  // pad design (369 t, 1.33 TJ). A 14 cm slab at 1,900 kg/m3 = 958 MJ/m2.
  sinter_MJ_per_kg: 3.6,
  pad_slab_m: 0.14,
  pad_skin_m: 0.05,           // the cheaper option offered to the owner
  sintered_density: 1900,
  pad_side_m: 36.4,           // landing-pad.json
  // Solar: see model.mjs sunSeries. tau 0.5 at Jezero (Perseverance MEDA,
  // non-storm season) and 0.4 at Korolev (EST).
  tau: { jezero: 0.5, korolev: 0.4 },
  soiling: 0.10,              // average panel dust loss with robot cleaning (EST)
  conversion: 0.05,           // inverters and cables inside a district (EST)
  battery_round_trip: 0.90,   // Li-ion pack (EST)
  battery_dod: 0.80,
  // Keep-warm at night and in winter: a share of installed plant draw plus a
  // flat draw per parked vehicle (EST; Mars night -80 C, Korolev winter -125 C).
  keepwarm_frac: { jezero: 0.03, korolev: 0.05 },
  keepwarm_vehicle_W: { jezero: 1000, korolev: 1500 },   // parked in the depot or plugged in
  // Long cables: two-conductor aluminium, 3 kV DC (EST), resistivity of
  // aluminium 2.8e-8 ohm m (cold Mars lowers it; ignored).
  trunk_kV: 3,
  al_ohm_m: 2.8e-8,
  // Dust storm: solar down to 10% for 30 sols (EST, 2018 global storm reached tau > 10).
  storm_solar: 0.10,
  // ---- power hardware (layout2.mjs sizes hubs and cables from these, works2.mjs counts the losses)
  // A hub is a row of power-hub modules. Each: a +-10 kV DC switchboard (busbars and breakers
  // for 1,250 A, 25 MW through) and one 2.0 MW isolated SiC DC-DC converter between it and the
  // hub's 1 kV bus, 98.5% efficient at full load (EST, the upper end of demonstrated
  // medium-voltage SiC converters): 30 kW of heat for its 31 m2 radiator. Power crosses one
  // converter where it joins the 20 kV network (solar, reactors) and one where it leaves it
  // (districts, the landing zone, the main hub's batteries); the main hub's own through-flow is switched, not converted.
  hub: { rating_W: 2.0e6, eff: 0.985, mv_V: 20000, lv_V: 1000 },
  // The solar hub is sized for the field's clean-panel peak at half the average soiling:
  // the best sun on a 22 degree panel over 600 sols from landing (works2 sunHour), as a share of the
  // 500 W/m2 rating. On the year's best noon with freshly cleaned panels it clips under 1%.
  solar_peak_share: { jezero: 0.982, korolev: 0.631 },
  // Cables: two-core aluminium (out and back) in the 0.6 m ploughed slot. A core is the larger
  // of the size that holds the loss at rated load to loss_max and the size whose heat the
  // backfill carries away, q = 2 pi k dT / ln(2 d / r): k 0.08 W/m K for packed regolith fines
  // (EST; InSight measured 0.039 in undisturbed regolith), the pair 0.5 m deep as a 25 mm
  // bundle, the conductor held 100 K over the ~220 K ground at that depth (about 50 C at Jezero;
  // XLPE is rated 90 C): 13.6 W per metre of route. Then the next standard size; 35 mm2 at least
  // on the 20 kV network, 16 mm2 at 1 kV (10 mm2 for the solar field's own wiring).
  cable: { al_ohm_m: 2.8e-8, loss_max: 0.03, k_soil: 0.08, depth_m: 0.5, bundle_r_m: 0.025, dT_K: 100,
    sizes_mm2: [10, 16, 25, 35, 50, 70, 95, 120, 150, 185, 240, 300, 400, 500, 630, 800, 1000, 1200, 1600, 2000], mv_min_mm2: 35, lv_min_mm2: 16 },
  // Solar field collection (not links): each row's strings at 1.5 kV to the solar hub, 3% loss.
  field_V: 1500,
  // A paver's sinter head draws about 600 kW (the engine's figure, programs.mjs); the
  // landing-zone trunk and hub are sized for half the pavers heating at once.
  paver_draw_W: 600000,
  // Propellant plant, from its modules' own draws: PEM electrolysis at 50 kWh per kg of H2
  // (79% of its higher heating value), and 0.5 kg of H2 per kg of CH4 (CO2 + 4 H2 -> CH4 + 2 H2O,
  // the water split again). The Sabatier and liquefier modules run at the electrolyser's pace.
  electrolysis_kWh_per_kg_H2: 50,
  H2_per_CH4: 0.5,
  tank_fill: 0.95,            // cryogenic tanks are filled to 95%, the rest ullage
};

// The manifests. Keys are design keys from content/season0 (legacy) or
// sketches.mjs (new). Counts are the plan.
export const MANIFEST = {
  // v2: every item is a design file in content/season0 (without .json).
  // Plants and tank farms are sets of pallet modules: a regolith plant is
  // intake + kiln + condenser, a propellant plant is electrolyser + Sabatier
  // + liquefier.
  jezero: {
    'reactor-unit': 10,
    'fold-array': 660,
    'battery-bank': 6,
    'power-hub': 12,
    'cable-reel': 3,
    'regolith-intake': 2, 'regolith-kiln': 2, 'regolith-condenser': 2,
    'prop-electrolyser': 2, 'prop-sabatier': 2, 'prop-liquefier': 2,
    'feed-bin': 2,
    'tank-lox': 3,
    'tank-ch4': 2,
    'data-centre': 8,
    excavator: 6,
    hauler: 6,
    grader: 5,
    paver: 10,
    'cable-layer': 2,
    carrier: 4,
    handler: 4,
    depot: 2,
    'pathfinder-rover': 2,
    scout: 2,
    beacon: 28,
    'lamp-post': 24,
  },
  korolev: {
    'reactor-unit': 20,
    'fold-array': 400,
    'battery-bank': 6,
    'power-hub': 11,
    'cable-reel': 3,
    'regolith-intake': 1, 'regolith-kiln': 1, 'regolith-condenser': 1,
    'prop-electrolyser': 3, 'prop-sabatier': 3, 'prop-liquefier': 3,
    'feed-bin': 1,
    'tank-lox': 6,
    'tank-ch4': 4,
    'data-centre': 8,
    excavator: 6,
    hauler: 6,
    grader: 5,
    paver: 8,
    'cable-layer': 2,
    carrier: 4,
    handler: 4,
    depot: 2,
    'pathfinder-rover': 2,
    scout: 2,
    beacon: 28,
    'lamp-post': 24,
  },
};


// Spares: counted in MANIFEST (they flew), not installed. They stand in the
// storage row of the storage district. With the hubs as rows of 2 MW modules
// (11 installed at Jezero, 9 at Korolev) the fleets pack into 120 and 119 pallets.
//   power-hub: one spare module per hub's worth of failure risk (a module lost at a
//     multi-module hub only derates it)
//   cable-reel: conductor for the next runs (reserve blocks, more fleet pads). At Jezero
//     the links (4.4 t of aluminium) and the solar field's own wiring (2.8 t) take two reels.
export const SPARES = {
  jezero: { 'power-hub': 1, 'cable-reel': 1 },
  korolev: { 'power-hub': 2 },
};
/** What is installed (or laid, for reels) of each design: the manifest less the spares. */
export const installed = (site) => Object.fromEntries(Object.entries(MANIFEST[site]).map(([k, q]) => [k, q - (SPARES[site]?.[k] || 0)]));

// Where the base scripts write their working files and maps.
export const OUT_DIR = process.env.ADF_BASE_OUT || '/tmp/adf-r2/base5/plan';

// Legacy designs not reused, and why.
export const DROPPED = {
  'habitat.json': 'no crew yet',
  'greenhouse.json': 'no crew yet',
  'solar-array.json': 'rows are 16 m long: cannot ride a pallet, six per full bay; replaced by the Fold array',
  'solar-tower.json': 'per tonne it yields half the energy of the Fold array even in Korolev summer (three vertical faces, one lit); would need a stowed state too',
  'comms-mast.json': 'Mars Starlink covers every site (owner decision)',
  'ice-rig.json': 'it has to stand on the ice; water comes from ice-cemented ground off the dome instead',
  'aircraft.json': 'no stowed state yet (must fold to ship)',
};

// Target stowed sizes for legacy designs that need a small revision to ride a pallet.
export const LEGACY_STOWED = {
  'lamp-post': { size: [6.2, 0.9, 1.8], note: 'ships lying down; as drawn' },
  'data-centre': { size: [2.7, 4.81, 5.4], note: 'trim 14 cm off its 2.84 m depth so it rides a pallet on its back' },
  'excavator': { size: [6.5, 2.7, 3.3], note: 'add a stowed state: cab mast and lamps fold to 2.7 m so it rides a pallet' },
};
