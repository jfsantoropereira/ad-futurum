import { ECON, MARS } from '../constants.js';
import { MATERIALS as PART_MATERIALS } from '../materials.js';
import { oreFromSoil, oreMassKg, sanitizeOre } from '../resources.js';

// What the ground is made of. One table serves cutting (cohesion, friction),
// slump (the steepest face a material stands at) and trafficability (bearing
// and shear under a wheel), so the three can never disagree about a material.
// A site's material map says which of these lies where; soil a machine has
// moved is `loose` wherever it comes to rest.
//
// Sources, and what is an estimate:
// - dust: aeolian drift. Viking "drift material": cohesion 1.6 +/- 1.2 kPa,
//   friction 18 deg; Pathfinder drift: 0.4 kPa, 34 deg; MER soils 20 to 25 deg
//   (Moore et al. 1987; Rover Team 1997; Sullivan et al. 2011). Taken as
//   1.0 kPa and 25 deg. Bearing at half that of loose soil is an estimate.
// - loose: sand sheets, disturbed and dumped regolith. Viking "crusty to
//   cloddy": 1.1 +/- 0.8 kPa, 34.5 deg. Cohesion is the design format's own
//   figure (1.5 kPa); friction 31 deg, which is the grip of 0.6 the browser
//   range drives on. Bearing is that of loose lunar and Mars simulants
//   (kc 1.4 kN/m2, kphi 820 kN/m3; Bekker n = 1), as before.
// - regolith: undisturbed crusted regolith, a duricrust over cloddy soil.
//   InSight duricrust about 5.8 kPa (Marteau et al. 2021); Viking "blocky":
//   5.5 +/- 2.7 kPa, 31 deg. Taken as 6 kPa and 33 deg. Twice the bearing of
//   loose soil is an estimate.
// - ice_cemented: regolith with pore ice, as off the Korolev dome. Strength of
//   frozen soil is in megapascals (Phoenix could only scrape it): a blade
//   does not cut it. Drives as firm ground.
// - rock, ice: not soil. Nothing drives on the ice dome.
// - graded: regolith cut and filled to a profile and compacted by the pass
//   (the `grade` job, and the roads of a site layout). The road figures as
//   before: a third of the rolling resistance, 25 times the bearing.
// - paved: sintered regolith (the `sinter` job). Drives as a graded road.
//
// `hold_deg` is the steepest face the material stands at. Loose soil and dust
// rest at the 34 deg angle of repose. A face cut in crusted regolith stands
// at 45 deg: with 6 kPa of cohesion at Mars gravity its strength is that of a
// soil of about 60 kPa unconfined strength on Earth, which is cut at 1:1 for a
// trench of this depth (an estimate; Culmann's wedge gives more).
//
// `shear` is the cohesion of what a wheel shears. A wheel on crusted ground
// breaks the crust under its grousers and pushes against the cloddy soil it
// makes, so it gets the loose figure there, not the crust's (an estimate that
// errs towards less traction).
//
// `rolling` is the firm-ground coefficient. On natural ground it is the
// browser range's own figure, so the server never rolls more cheaply than the
// range. `froude` sets the ride limit (see rideSpeed in model.js).
const natural = { rolling: 0.15, froude: 0.64 };
const road = { rolling: 0.05, froude: 4 };
export const GROUND = {
  dust: { soil: true, cohesion: 1000, friction_deg: 25, hold_deg: 34, kc: 700, kphi: 410e3, shear_m: 0.025, ...natural },
  loose: { soil: true, cohesion: MARS.regolith_cohesion, friction_deg: 31, hold_deg: 34, kc: 1400, kphi: 820e3, shear_m: 0.018, ...natural },
  regolith: { soil: true, cohesion: 4 * MARS.regolith_cohesion, friction_deg: 33, hold_deg: 45, kc: 2800, kphi: 1640e3, shear_m: 0.012, ...natural },
  ice_cemented: { soil: false, cohesion: 0, friction_deg: 31, hold_deg: 80, kc: 35e3, kphi: 20.5e6, shear_m: 0.006, ...natural },
  rock: { soil: false, cohesion: 0, friction_deg: 31, hold_deg: 80, kc: 35e3, kphi: 20.5e6, shear_m: 0.006, ...natural },
  ice: { soil: false, cohesion: 0, friction_deg: 6, hold_deg: 80, kc: 35e3, kphi: 20.5e6, shear_m: 0.006, ...natural, drive: false },
  graded: { soil: true, cohesion: 0, friction_deg: 31, hold_deg: 34, kc: 35e3, kphi: 20.5e6, shear_m: 0.006, ...road, road: true },
  paved: { soil: false, cohesion: 0, friction_deg: 31, hold_deg: 80, kc: 35e3, kphi: 20.5e6, shear_m: 0.006, ...road, road: true },
};
for (const props of Object.values(GROUND)) {
  props.grip = Math.tan(props.friction_deg * Math.PI / 180);
  props.shear = Math.min(props.cohesion, MARS.regolith_cohesion);
  props.hold = Math.tan(props.hold_deg * Math.PI / 180);
}
export const MATERIALS = Object.keys(GROUND);
/** Materials a blade can cut. */
export const SOILS = MATERIALS.filter((name) => GROUND[name].soil && name !== 'graded');
/** What a blade meets when it cuts this material: graded ground is compacted loose soil. */
export const cutAs = (material) => material === 'graded' ? 'loose' : material;

// A hopper holds two kinds of soil, dust and regolith, by volume. Bank and
// loose density are taken as equal, so volume is conserved as soil moves.
export const soilDensity = (material) => material === 'ice' ? 920 : MARS.regolith_density;
export const volumeOf = (soil) => soil[0] + soil[1];
export const massOf = (soil, ore = null) => {
  const kg = ore ? oreMassKg(ore) : 0;
  return kg > 0 ? kg : soil[0] * soilDensity('dust') + soil[1] * soilDensity('regolith');
};
export function stateOre(state) {
  const clean = sanitizeOre(state?.ore);
  if (clean) return clean;
  const soil = state?.soil;
  return soil && volumeOf(soil) > 0 ? sanitizeOre(oreFromSoil(soil)) : null;
}

// Sintering turns regolith into a slab at the density the game's materials
// table gives sintered regolith, for that table's embodied energy plus the
// manufacturing share every structure pays: 1,900 kg/m3 and 3.6 MJ/kg.
export const SINTER = {
  density: PART_MATERIALS.regolith.density,
  J_per_kg: PART_MATERIALS.regolith.energy * 1e6 * (1 + ECON.structure_manufacturing_factor),
};
