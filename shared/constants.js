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
// Its reactors serve the machines of every owner that can take `floor_W` of them.
export const PUBLIC = { name: 'PUBLIC', floor_W: 1000 };

export const SITES = {
  starbase: { body: 'earth', name: 'Starbase', lat: 25.9968, lon: -97.1553, radius_m: 6000 },
  jezero:   { body: 'mars',  name: 'Jezero',   lat: 18.44,   lon: 77.45,    radius_m: 22500 },
  korolev:  { body: 'mars',  name: 'Korolev',  lat: 72.77,   lon: 164.58,   radius_m: 41000 },
};

export const FORMAT = 'adf/0';
