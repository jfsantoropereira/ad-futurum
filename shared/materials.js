// Materials. density kg/m^3, energy = embodied energy MJ/kg (cradle to gate,
// typical literature values), yield MPa, color for rendering.

export const MATERIALS = {
  steel:        { name: 'Steel',            density: 7850, energy: 25,   yield: 250, color: '#8a8f96' },
  stainless:    { name: 'Stainless steel',  density: 8000, energy: 56,   yield: 215, color: '#c9ccd1' },
  aluminum:     { name: 'Aluminum',         density: 2700, energy: 155,  yield: 276, color: '#d9d6cf' },
  titanium:     { name: 'Titanium',         density: 4430, energy: 500,  yield: 880, color: '#a9a39b' },
  copper:       { name: 'Copper',           density: 8960, energy: 60,   yield: 70,  color: '#c2703d' },
  cfrp:         { name: 'Carbon composite', density: 1600, energy: 290,  yield: 600, color: '#2b2d31' },
  gfrp:         { name: 'Glass composite',  density: 1900, energy: 100,  yield: 300, color: '#e6e1d3' },
  hdpe:         { name: 'Polyethylene',     density: 950,  energy: 80,   yield: 26,  color: '#f1efe9' },
  polycarbonate:{ name: 'Polycarbonate',    density: 1200, energy: 110,  yield: 62,  color: '#bcd7e0' },
  rubber:       { name: 'Rubber',           density: 1100, energy: 100,  yield: 15,  color: '#26262a' },
  glass:        { name: 'Glass',            density: 2500, energy: 15,   yield: 40,  color: '#9fd0d8' },
  concrete:     { name: 'Concrete',         density: 2400, energy: 1.1,  yield: 3,   color: '#b5b0a6' },
  insulation:   { name: 'Insulation foil',  density: 300,  energy: 150,  yield: 5,   color: '#d9a441' },
  fabric:       { name: 'Pressure fabric',  density: 1400, energy: 130,  yield: 400, color: '#efe9dc' },
  electronics:  { name: 'Electronics',      density: 2000, energy: 3000, yield: 50,  color: '#1f6f5c' },
  regolith:     { name: 'Sintered regolith',density: 1900, energy: 3,    yield: 20,  color: '#b5694a' },
  basalt_fiber: { name: 'Basalt fiber',     density: 2700, energy: 20,   yield: 400, color: '#5b534c' },
};

// Tank contents. Not priced as manufactured goods; priced by energy to make.
export const FLUIDS = {
  water:   { name: 'Water',   density: 1000, energy: 0.01 },
  oxygen:  { name: 'Liquid oxygen',  density: 1141, energy: 1.5 },
  methane: { name: 'Liquid methane', density: 422,  energy: 55 },
  hydrogen:{ name: 'Liquid hydrogen',density: 71,   energy: 180 },
  co2:     { name: 'Liquid CO2',     density: 1101, energy: 2.5 },
  empty:   { name: 'Empty',   density: 0,    energy: 0 },
};

export const BATTERY_CHEM = {
  // pack-level figures
  nmc: { name: 'Li-ion NMC', wh_per_kg: 180, density: 2200, c_rate: 3, energy: 120, color: '#2f6fb0' },
  lfp: { name: 'Li-ion LFP', wh_per_kg: 130, density: 2000, c_rate: 4, energy: 100, color: '#3f8f6f' },
};

export const SOLAR_TECH = {
  silicon:         { name: 'Silicon',         efficiency: 0.20, kg_per_m2: 3.0, mj_per_m2: 4000,  color: '#1d3a6b' },
  triple_junction: { name: 'Triple junction', efficiency: 0.29, kg_per_m2: 2.0, mj_per_m2: 12000, color: '#221f4f' },
};

// Electric motors. On Mars the thin air barely cools, so continuous
// specific power is low compared with Earth figures.
export const MOTOR = {
  w_per_kg: 1500,
  nm_per_kg: 15,    // rotary actuator continuous torque density (N·m/kg)
  n_per_kg: 300,    // linear actuator continuous force density (N/kg)
  density: 4500,
  energy: 80,       // MJ/kg (copper, steel, magnets)
  efficiency: 0.9,
  color: '#3a3d44',
};

// A ferrous induction furnace uses roughly 500 kWh per tonne melted (EU
// Foundries BREF). At an assumed 50 kg/h per cubic metre of installed box,
// that is 25 kW/m³. The box represents the furnace and fabrication equipment.
export const FABRICATOR = {
  w_per_m3: 25000,
  density: 350, // kg/m³ of equipment and enclosure
  energy: 100,  // MJ/kg to make that equipment
  color: '#bc683a',
};

// ISRU process equipment, sized like the fabricator: a box whose volume sets
// its electrical rating and mass (kg/m³ of equipment and enclosure, MJ/kg to
// make it). Game figures of the same order as packaged industrial skids;
// the kiln sits just above the induction furnace in FABRICATOR. The recipes
// these run are in shared/refining.js.
export const ISRU_APPARATUS = {
  co2_capture:      { name: 'CO2 capture unit',          w_per_m3: 8000,  density: 280, energy: 110, color: '#6b8e9b' },
  water_extractor:  { name: 'Water extractor',           w_per_m3: 15000, density: 320, energy: 90,  color: '#4c7ea8' },
  electrolyzer:     { name: 'Water/CO2 electrolyzer',    w_per_m3: 30000, density: 420, energy: 140, color: '#3c8d7d' },
  sabatier_reactor: { name: 'Sabatier/chemical reactor', w_per_m3: 12000, density: 360, energy: 130, color: '#c47b3b' },
  smelter:          { name: 'Smelter / MRE kiln',        w_per_m3: 35000, density: 500, energy: 95,  color: '#a84a32' },
};

// Thickness of the wheel rim used for both its mass and its load limit.
export const WHEEL_RIM_M = 0.006;

// The minerals the ground is dug as, and the arithmetic of carrying them: one
// registry, kept in minerals-core.js and re-exported by resources.js.
export {
  MINERAL_KEYS, MINERALS, emptyOre, isMineralKey, normalizeFractions, bulkDensityOf, oreMassKg, oreFractions, oreFromVolume,
  addOre, scaleOre, subtractOre, takeOreShare, sanitizeOre, defaultFractionsForMaterial, defaultOreForSoil, oreSummary,
} from './minerals-core.js';
