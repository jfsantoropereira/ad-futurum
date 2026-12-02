// Sketches of the new Season 0 v2 designs, only detailed enough for
// SUPERSEDED for Season 0 v2 (gate-2 plan only): see layout2.mjs, works2.mjs, render2.mjs and tools/content/fleet.mjs.
// computeDesign() to give honest mass, power and dig numbers. They are not
// the design files: the content agent builds those to the targets here.
// `stowed` is the target packed box [x, y, z] in metres (y up) that the
// real design must reach with its stowed state; packing uses it.

const AL = 'aluminum', ST = 'steel';
const brain = (x = 0, y = 1.6, z = 0) => [
  { type: 'computer', size: [0.4, 0.3, 0.4], power_w: 400, pos: [x, y, z] },
  { type: 'starlink', pos: [x, y + 0.4, z] },
];

export const SKETCHES = {
  // 40 kWe fission unit on a skid, with its own switchgear. Ships on one pallet.
  'reactor-unit': {
    role: 'Fission power, 40 kWe, 200 m keep-out. Sits in a dug pit with a regolith berm for shielding.',
    stowed: [5.5, 2.66, 5.5],
    design: { format: 'adf/0', name: 'Reactor unit', kind: 'structure', parts: [
      { type: 'box', size: [5.5, 0.22, 5.5], pos: [0, 0.11, 0], material: AL, shell: 0.006 },
      { type: 'reactor', power_w: 40000, pos: [0, 0.22 + 1.2, 0] },
      { type: 'box', size: [1.2, 1.6, 0.8], pos: [2.1, 1.02, 2.1], material: AL, shell: 0.004 },
      ...brain(2.1, 1.95, 1.2),
      { type: 'light', power_w: 30, pos: [-2.6, 0.4, -2.6] },
    ] },
  },
  // Pallet-packed fixed solar array: 12 rows of 5.4 x 2.0 m silicon panels at 22 deg.
  'fold-array': {
    role: 'Fixed tilted solar array, 13 kW at clear noon. Rows fold flat into a stack for a pallet.',
    stowed: [5.6, 0.34, 2.3],
    design: { format: 'adf/0', name: 'Fold array', kind: 'structure', parts: [
      { type: 'solar_panel', size: [5.4, 2.0], tech: 'silicon', pos: [0, 1.2, -14.3], rot: [22, 0, 0], array: { count: [1, 1, 12], step: [0, 0, 2.6] } },
      { type: 'cylinder', radius: 0.05, height: 1.1, pos: [-2.2, 0.55, -14.3], material: AL, shell: 0.003, array: { count: [2, 1, 12], step: [4.4, 0, 2.6] } },
      { type: 'box', size: [0.12, 0.08, 30], pos: [-2.2, 0.04, 0], material: AL, shell: 0.003, array: { count: [2, 1, 1], step: [4.4, 0, 0] } },
      { type: 'box', size: [0.8, 0.6, 0.6], pos: [0, 0.3, 15.6], material: AL, shell: 0.004 },
    ] },
  },
  // Self-propelled grader-dozer. 4 m blade. 3.5 t of sintered ballast is cast on Mars.
  grader: {
    role: 'Grades roads, pads and terraces; pushes berms. 4 m blade (wings fold back to ship), small hopper for trimming spoil.',
    stowed: [6.7, 2.3, 3.6],
    design: { format: 'adf/0', name: 'Grader', kind: 'vehicle', parts: [
      { type: 'box', size: [5.6, 0.6, 2.6], pos: [0, 1.0, 0], material: ST, shell: 0.008 },
      { type: 'box', size: [3.0, 0.4, 1.1], pos: [-0.8, 1.5, 0], material: 'regolith' },   // ballast, made on Mars
      { type: 'battery', size: [1.6, 0.6, 1.3], chem: 'lfp', pos: [1.2, 1.6, 0] },
      { type: 'wheel', radius: 0.7, width: 0.5, motor_w: 9000, steer: true, pos: [2.0, 0.7, 1.55], mirror: 'z' },
      { type: 'wheel', radius: 0.7, width: 0.5, motor_w: 9000, pos: [0, 0.7, 1.55], mirror: 'z' },
      { type: 'wheel', radius: 0.7, width: 0.5, motor_w: 9000, pos: [-2.0, 0.7, 1.55], mirror: 'z' },
      { type: 'scoop', width: 4.0, depth: 0.25, motor_w: 12000, pos: [3.3, 0.35, 0], material: ST },
      { type: 'hopper', size: [1.6, 0.8, 2.2], pos: [-2.1, 1.7, 0], material: AL, shell: 0.005 },
      { type: 'light', power_w: 80, pos: [2.8, 1.4, 0.9], mirror: 'z' },
      ...brain(0.6, 1.5, 0.9),
    ] },
  },
  // Microwave sinter paver. Draws grid power through a trailing cable; the
  // sinter head has no game part yet, so its draw rides on a motor part and
  // its hardware is an electronics box at 2 kg/kW (estimate).
  paver: {
    role: 'Sinters a 4 m strip of graded regolith in place: landing pads, aprons. 250 kW from a trailing cable. Head folds to 3.6 m to ship.',
    stowed: [6.2, 2.7, 3.6],
    design: { format: 'adf/0', name: 'Sinter paver', kind: 'machine', parts: [
      { type: 'box', size: [5.2, 0.5, 2.6], pos: [0, 0.9, 0], material: ST, shell: 0.006 },
      { type: 'box', size: [1.2, 0.5, 4.0], pos: [2.4, 0.4, 0], material: 'electronics', shell: 0.02 },   // sinter head and supplies
      { type: 'motor', power_w: 250000, pos: [0.6, 1.5, 0] },                                             // stands for the head's draw
      { type: 'battery', size: [1.0, 0.4, 1.0], chem: 'lfp', pos: [-1.2, 1.4, 0] },
      { type: 'wheel', radius: 0.55, width: 0.45, motor_w: 4000, steer: true, pos: [1.4, 0.55, 1.5], mirror: 'z' },
      { type: 'wheel', radius: 0.55, width: 0.45, motor_w: 4000, pos: [-1.6, 0.55, 1.5], mirror: 'z' },
      { type: 'cylinder', radius: 0.9, height: 0.9, pos: [-2.2, 1.8, 0], rot: [90, 0, 0], material: AL, shell: 0.006 },   // cable drum
      { type: 'light', power_w: 80, pos: [2.6, 1.3, 1.0], mirror: 'z' },
      ...brain(-0.2, 1.4, 0.9),
    ] },
  },
  // Cable plough: cuts a narrow slot, lays cable from the drum and closes it.
  'cable-layer': {
    role: 'Ploughs a 0.6 m slot and lays power cable from a drum in one pass. Carries one 2 km reel.',
    stowed: [6.0, 2.6, 3.4],
    design: { format: 'adf/0', name: 'Cable layer', kind: 'vehicle', parts: [
      { type: 'box', size: [4.8, 0.5, 2.2], pos: [0, 0.9, 0], material: ST, shell: 0.006 },
      { type: 'battery', size: [1.2, 0.5, 1.0], chem: 'lfp', pos: [1.4, 1.4, 0] },
      { type: 'wheel', radius: 0.6, width: 0.45, motor_w: 7000, steer: true, pos: [1.6, 0.6, 1.3], mirror: 'z' },
      { type: 'wheel', radius: 0.6, width: 0.45, motor_w: 7000, pos: [-1.6, 0.6, 1.3], mirror: 'z' },
      { type: 'scoop', width: 0.3, depth: 0.6, motor_w: 8000, pos: [-2.7, 0.3, 0], material: ST },
      { type: 'cylinder', radius: 1.0, height: 1.2, pos: [-0.8, 2.1, 0], rot: [90, 0, 0], material: ST, shell: 0.008 },
      { type: 'light', power_w: 60, pos: [2.3, 1.3, 0.8], mirror: 'z' },
      ...brain(0.4, 1.4, 0.8),
    ] },
  },
  // Low flatbed for one 8 m pallet (it overhangs) or one full-bay item up to 35 t.
  carrier: {
    role: 'Moves cargo from the ships to the base: one 8 m pallet (16.7 t with deck) or one full-bay item up to 35 t.',
    stowed: [7.2, 2.0, 3.2],
    design: { format: 'adf/0', name: 'Carrier', kind: 'vehicle', parts: [
      { type: 'box', size: [7.2, 0.35, 3.2], pos: [0, 1.0, 0], material: AL, shell: 0.008 },
      { type: 'box', size: [1.0, 1.0, 3.0], pos: [3.1, 1.7, 0], material: AL, shell: 0.004 },
      { type: 'battery', size: [2.2, 0.35, 2.4], chem: 'lfp', pos: [-1.0, 0.7, 0] },
      { type: 'wheel', radius: 0.7, width: 0.5, motor_w: 12000, steer: true, pos: [2.6, 0.7, 1.35], mirror: 'z' },
      { type: 'wheel', radius: 0.7, width: 0.5, motor_w: 12000, pos: [0, 0.7, 1.35], mirror: 'z' },
      { type: 'wheel', radius: 0.7, width: 0.5, motor_w: 12000, pos: [-2.6, 0.7, 1.35], mirror: 'z' },
      { type: 'light', power_w: 80, pos: [3.6, 1.6, 1.2], mirror: 'z' },
      ...brain(3.1, 2.4, 0),
    ] },
  },
  // Tracked crane-arm robot: takes items off the carriers, unfolds arrays, sets plant.
  handler: {
    role: 'Crane-arm robot: lifts items off the carriers, unfolds arrays, sets plant on its pad. 8 m reach, 6 t at 4 m.',
    stowed: [6.4, 2.6, 3.4],
    design: { format: 'adf/0', name: 'Handler', kind: 'vehicle', parts: [
      { type: 'box', size: [4.6, 0.7, 2.6], pos: [0, 0.95, 0], material: ST, shell: 0.008 },
      { type: 'box', size: [2.2, 0.5, 2.2], pos: [-1.0, 1.55, 0], material: 'regolith' },   // counterweight, made on Mars
      { type: 'battery', size: [1.2, 0.5, 1.2], chem: 'lfp', pos: [1.2, 1.55, 0] },
      { type: 'wheel', radius: 0.6, width: 0.5, motor_w: 6000, steer: true, pos: [1.6, 0.6, 1.3], mirror: 'z' },
      { type: 'wheel', radius: 0.6, width: 0.5, motor_w: 6000, pos: [-1.6, 0.6, 1.3], mirror: 'z' },
      { type: 'cylinder', radius: 0.5, height: 0.6, pos: [0.4, 1.6, 0], material: ST, shell: 0.01 },
      { type: 'box', size: [8.0, 0.4, 0.4], pos: [3.6, 2.6, 0], rot: [0, 0, 20], material: ST, shell: 0.008 },
      { type: 'motor', power_w: 20000, pos: [0.4, 2.1, 0] },
      { type: 'light', power_w: 80, pos: [2.2, 1.5, 1.0], mirror: 'z' },
      ...brain(-1.6, 1.4, 0.9),
    ] },
  },
  // Charging and maintenance hall for the fleet.
  depot: {
    role: 'Vehicle depot: four 100 kW charging bays under a frame shelter, a service arm, spares racks.',
    stowed: [7.0, 2.6, 3.4],
    design: { format: 'adf/0', name: 'Vehicle depot', kind: 'structure', parts: [
      { type: 'box', size: [30, 0.3, 14], pos: [0, 0.15, 0], material: 'regolith' },                  // sintered floor, made on Mars
      { type: 'cylinder', radius: 0.18, height: 7, pos: [-14, 3.5, -6.6], material: ST, shell: 0.008, array: { count: [5, 1, 2], step: [7, 0, 13.2] } },
      { type: 'box', size: [30, 0.4, 0.4], pos: [0, 7, -6.6], material: ST, shell: 0.006, array: { count: [1, 1, 2], step: [0, 0, 13.2] } },
      { type: 'box', size: [30.4, 0.05, 14.4], pos: [0, 7.3, 0], material: 'fabric', shell: 0.002 },
      { type: 'box', size: [1.2, 2.0, 0.8], pos: [-10.5, 1.3, -5.6], material: AL, shell: 0.004, array: { count: [4, 1, 1], step: [7, 0, 0] } },
      { type: 'box', size: [2, 2.4, 6], pos: [13.6, 1.5, 0], material: ST, shell: 0.006 },
      { type: 'light', power_w: 150, pos: [-10.5, 6.6, 0], array: { count: [4, 1, 1], step: [7, 0, 0] } },
      ...brain(13.6, 3.0, 0),
    ] },
  },
  // District switchgear, DC bus and converters.
  'power-hub': {
    role: 'District switchgear and converters; the node every cable run starts and ends at. 1 MW.',
    stowed: [5.0, 2.5, 2.5],
    design: { format: 'adf/0', name: 'Power hub', kind: 'structure', parts: [
      { type: 'box', size: [5.0, 2.4, 2.4], pos: [0, 1.3, 0], material: AL, shell: 0.006 },
      { type: 'box', size: [4.6, 1.6, 2.0], pos: [0, 1.1, 0], material: 'copper', shell: 0.004 },   // bus bars, transformer windings
      { type: 'box', size: [1.2, 1.0, 1.0], pos: [1.6, 1.0, 0], material: 'electronics', shell: 0.01 },
      ...brain(-1.8, 2.7, 0),
      { type: 'light', power_w: 40, pos: [2.6, 2.4, 0] },
    ] },
  },
  // Steel feed bin with a conveyor into the regolith plant.
  'feed-bin': {
    role: 'Receives hauled regolith and meters it into a regolith plant: one sol of feed.',
    stowed: [6.0, 2.6, 4.0],
    design: { format: 'adf/0', name: 'Feed bin', kind: 'structure', parts: [
      { type: 'hopper', size: [5.0, 2.5, 4.0], pos: [0, 2.8, 0], material: ST, shell: 0.006 },
      { type: 'cylinder', radius: 0.12, height: 2.0, pos: [-2.3, 1.0, -1.8], material: ST, shell: 0.006, array: { count: [2, 1, 2], step: [4.6, 0, 3.6] } },
      { type: 'box', size: [8.0, 0.4, 1.0], pos: [6.0, 1.2, 0], rot: [0, 0, 12], material: AL, shell: 0.004 },
      { type: 'motor', power_w: 3000, pos: [9.6, 2.0, 0] },
      ...brain(0, 0.5, 1.6),
    ] },
  },
  // Landing zone beacon: mast with light, lidar target and link.
  beacon: {
    role: 'Marks a landing spot or the zone edge: strobe, lidar target and link; solar and battery.',
    stowed: [6.2, 0.5, 0.8],
    design: { format: 'adf/0', name: 'Beacon', kind: 'structure', parts: [
      { type: 'cylinder', radius: 0.08, height: 6, pos: [0, 3, 0], material: AL, shell: 0.004 },
      { type: 'box', size: [1.2, 0.1, 1.2], pos: [0, 0.05, 0], material: AL, shell: 0.004 },
      { type: 'solar_panel', size: [0.8, 0.6], tech: 'silicon', pos: [0, 4.0, 0.3], rot: [30, 0, 0] },
      { type: 'battery', size: [0.4, 0.3, 0.3], chem: 'lfp', pos: [0, 0.3, 0] },
      { type: 'light', power_w: 40, pos: [0, 6.1, 0], color: '#ff7a45' },
      ...brain(0, 4.6, 0),
    ] },
  },
  // Pallet of aluminium power cable on drums. The game prices the cable as a
  // site link; this item only stands for its mass in the ship.
  'cable-reel': {
    role: 'Two drums of aluminium power cable, 6 t of conductor. Mass equals the cable links it becomes.',
    stowed: [3.0, 2.4, 3.0],
    design: { format: 'adf/0', name: 'Cable reel', kind: 'structure', parts: [
      { type: 'cylinder', radius: 1.4, height: 1.1, pos: [0, 1.4, -0.6], rot: [90, 0, 0], material: AL, shell: 0.05, array: { count: [1, 1, 2], step: [0, 0, 1.2] } },
    ] },
    note: 'solid aluminium cylinders stand for wound conductor; ~6 t',
  },
};
