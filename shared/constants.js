// Physical and game constants. Everything in SI units.

export const MARS = {
  g: 3.721,               // m/s^2
  radius_m: 3389500,
  air_density: 0.020,     // kg/m^3, mean at datum
  speed_of_sound: 240,    // m/s
  pressure_pa: 610,
  solar_constant: 586,    // W/m^2 above the atmosphere at mean distance
  surface_irradiance: 500,// W/m^2, clear noon, sun overhead
  sol_s: 88775.244,
  obliquity_deg: 25.19,
  regolith_density: 1500, // kg/m^3, loose
  regolith_cohesion: 1500,// Pa
  regolith_friction_deg: 35,
};

export const EARTH = {
  g: 9.80665,
  radius_m: 6371000,
  air_density: 1.225,
  solar_constant: 1361,
};

export const AU_M = 149597870700;

// Starship cargo. Bay figures are from the Starship Users Guide v1 (2020);
// payload to the Mars surface is SpaceX's stated target. All configurable.
export const STARSHIP = {
  payload_kg: 100000,
  bay_diameter_m: 8,
  bay_height_m: 17.24,
  max_pieces: 240,
};

const palletCount = 6;
const palletDeck_m = 0.15;
// Game estimate for an aluminum honeycomb deck with reinforced rim and fittings.
const palletDeck_kg_per_m2 = 25;
const palletDeck_kg = Math.PI * (STARSHIP.bay_diameter_m / 2) ** 2 * palletDeck_kg_per_m2;
export const PALLET = {
  count: palletCount,
  diameter_m: STARSHIP.bay_diameter_m,
  deck_thickness_m: palletDeck_m,
  deck_areal_density_kg_per_m2: palletDeck_kg_per_m2,
  deck_mass_kg: palletDeck_kg,
  pitch_m: STARSHIP.bay_height_m / palletCount,
  load_height_m: STARSHIP.bay_height_m / palletCount - palletDeck_m,
  payload_kg: STARSHIP.payload_kg / palletCount - palletDeck_kg,
  max_pieces: 50,
};

// Economy placeholders. Not balanced yet. There is no money on Earth and no
// starting balance: joules only come from what a player's machines produce on Mars.
export const ECON = {
  transfer_efficiency: 0.9,
  structure_manufacturing_factor: 0.2,
};

// The commons: a reserved owner, like FOUNDER, of each site's public reactors.
// Rebalanced as a survival/bootstrapping trickle: capped output, per-owner rate cap,
// partial SoC charge ceiling, and excluded from trial rate scaling.
export const PUBLIC = {
  name: 'PUBLIC',
  floor_W: 250,
  max_output_W: 6000,
  per_owner_cap_W: 2000,
  max_charge_fraction: 0.5,
  scale_with_rate: false,
};

// Market microstructure rules to prevent zero-volume dust/penny-jumping order spam
// while keeping all holds/transfers strictly double-entry accounted.
export const MARKET_RULES = {
  price_tick_mJ_per_J: 25,
  min_price_mJ_per_J: 50,
  min_energy_J: 1_000_000, // 1 MJ minimum energy order size
  min_order_lifetime_ms: 300_000, // 5 min minimum lifetime so short expiries cannot bypass cancel cooldown
  earnest_hold_bps: 500, // 5% earnest collateral hold on resting energy buy orders
  cancel_cooldown_ms: 60_000, // 60s cooldown after canceling a zero-fill order
  max_zero_fill_cancels_window: 5, // max zero-fill cancels per player/site/kind/window
  zero_fill_window_ms: 3_600_000, // 1-hour rolling window
  max_open_orders_per_kind: 4, // max open orders per player/site/kind
};

// Physics-and-economics guardrails for grid banks and paid sockets to prevent
// risk-free reverse-arbitrage loops and single-tick bank drainage.
export const GRID_GUARDRAILS = {
  transfer_efficiency: ECON.transfer_efficiency,
  round_trip_efficiency: ECON.transfer_efficiency * ECON.transfer_efficiency, // 0.81
  base_bank_ask_mJ_per_J: 1000, // stored bank energy floor at 100% SoC (>= 1.0 J/J)
  soc_scarcity_premium_mJ_per_J: 500, // nonlinear quadratic premium as SoC -> 0
  min_reserve_soc: 0.10, // commercial discharge floor (par debt redemption stays exempt)
  max_round_soc_frac: 0.15, // max 15% of bank capacity discharged per commercial settlement round
  min_socket_price_mJ_per_J: 900, // strictly above 810 mJ/J round-trip floor
};

export function roundUpToTick(value, tick = MARKET_RULES.price_tick_mJ_per_J) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.ceil(value / tick) * tick;
}

/**
 * Dynamic minimum ask price (in mJ/J) for commercial stored bank energy as a
 * nonlinear function of state-of-charge (soc in [0, 1]).
 * 100% SoC -> 1000 mJ/J, 50% SoC -> 1125 mJ/J, 20% SoC -> 1325 mJ/J, 0% SoC -> 1500 mJ/J.
 */
export function bankMinAsk_mJ(soc) {
  const s = Math.max(0, Math.min(1, Number.isFinite(soc) ? soc : 0));
  const raw = GRID_GUARDRAILS.base_bank_ask_mJ_per_J
    + GRID_GUARDRAILS.soc_scarcity_premium_mJ_per_J * (1 - s) ** 2;
  return roundUpToTick(Math.round(raw), MARKET_RULES.price_tick_mJ_per_J);
}

/**
 * Minimum SoC down to which a bank may commercially discharge at `price_mJ_per_J`,
 * respecting both the nonlinear SoC pricing curve and `min_reserve_soc`.
 * Returns null if `price_mJ_per_J` is below `base_bank_ask_mJ_per_J`.
 */
export function minDischargeSocForPrice(price_mJ_per_J) {
  const base = GRID_GUARDRAILS.base_bank_ask_mJ_per_J;
  const premium = GRID_GUARDRAILS.soc_scarcity_premium_mJ_per_J;
  if (!Number.isFinite(price_mJ_per_J) || price_mJ_per_J < base) return null;
  if (price_mJ_per_J >= base + premium) return GRID_GUARDRAILS.min_reserve_soc;
  const curveSoc = 1 - Math.sqrt((price_mJ_per_J - base) / premium);
  return Math.max(GRID_GUARDRAILS.min_reserve_soc, curveSoc);
}

export const SITES = {
  starbase: { body: 'earth', name: 'Starbase', lat: 25.9968, lon: -97.1553, radius_m: 6000 },
  jezero:   { body: 'mars',  name: 'Jezero',   lat: 18.44,   lon: 77.45,    radius_m: 22500 },
  korolev:  { body: 'mars',  name: 'Korolev',  lat: 72.77,   lon: 164.58,   radius_m: 41000 },
};

export const FORMAT = 'adf/0';
