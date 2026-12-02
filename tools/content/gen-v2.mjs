#!/usr/bin/env node
// Writes the Season 0 v2 founder designs (robotic precursor base) into
// content/season0/. Legacy designs stay in gen.mjs. Each design that does not
// fit an 8 m pallet (2.72 m load height) as it stands on Mars has a `stowed`
// state that folds it to fit; the rule that stowing may not push two parts
// deeper into each other is checked by computeDesign.
//   node tools/content/gen-v2.mjs            write every v2 design
//   node tools/content/gen-v2.mjs grader     write only the named ones
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeDesign, reactorGeometry } from '../../shared/design.js';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../content/season0');
const only = process.argv.slice(2);

// The base palette (same as gen.mjs) plus one accent for oxygen.
const WHITE = '#f1ece1', ORANGE = '#ff7a45', DARK = '#2b2d31', GREY = '#8d9197', ICE = '#7fb2d9';
const AL = 'aluminum', ST = 'steel', SS = 'stainless';
const D2R = Math.PI / 180;
const n = (v) => Math.round(v * 1000) / 1000;
const sin = (d) => Math.sin(d * D2R), cos = (d) => Math.cos(d * D2R);
const polar = (R, a, y) => [n(R * cos(a)), y, n(R * sin(a))];
/** A strut (cylinder, axis Y) from p0 to p1 lying in the XY plane at z. */
function strutXY([x0, y0], [x1, y1], z = 0) {
  const dx = x1 - x0, dy = y1 - y0;
  return { pos: [n((x0 + x1) / 2), n((y0 + y1) / 2), z], rot: [0, 0, n(-Math.atan2(dx, dy) / D2R)], height: n(Math.hypot(dx, dy)) };
}
/** A beam (box along X) from p0 to p1 in the XY plane at z, with section [h, w]. */
function beamXY([x0, y0], [x1, y1], z, [h, w]) {
  const dx = x1 - x0, dy = y1 - y0;
  return { size: [n(Math.hypot(dx, dy)), h, w], pos: [n((x0 + x1) / 2), n((y0 + y1) / 2), z], rot: [0, 0, n(Math.atan2(dy, dx) / D2R)] };
}
const brain = (pos, link = pos.map((v, i) => (i === 1 ? n(v + 0.2) : v)), cpu = [0.4, 0.3, 0.4], dish = [0.59, 0.38]) => [
  { type: 'computer', size: cpu, pos },
  { type: 'starlink', size: dish, pos: link },
];

const designs = {};
const notes = {};   // one line per design for MANIFEST.md and the report

// ---------------------------------------------------------------- reactor unit
{
  // The 40 kWe reactor part sets body and radiator; the unit adds a skid, a
  // steel collar the shielding berm is heaped against, switchgear with the
  // cable stub, and a mast with the link and a warning lamp beyond the
  // radiator's edge. It sits in a pit: the skid on the pit floor 1.8 m down.
  const g = reactorGeometry({ power_w: 40000 });
  const skidH = 0.2, ry = n(skidH + g.size[1] / 2);
  designs['reactor-unit'] = {
    name: 'Reactor unit', kind: 'structure', parts: [
      { type: 'box', size: [5.5, skidH, 5.5], pos: [0, skidH / 2, 0], material: AL, shell: 0.006, color: DARK },
      { type: 'reactor', power_w: 40000, pos: [0, ry, 0] },
      // berm collar: the regolith shield is heaped against this ring
      { type: 'cylinder', radius: 1.05, height: 1.1, pos: [0, n(skidH + 0.55), 0], material: ST, shell: 0.012, open: true, color: GREY },
      { type: 'cylinder', radius: 1.12, height: 0.16, pos: [0, n(skidH + 1.02), 0], material: ST, shell: 0.01, open: true, color: ORANGE },
      // switchgear and the cable stub the trunk cable is spliced to
      { type: 'box', size: [0.9, 1.3, 1.1], pos: [2.15, n(skidH + 0.65), 1.2], material: AL, shell: 0.004, color: WHITE },
      { type: 'cylinder', radius: 0.11, height: 0.85, pos: [3.0, 0.55, 1.2], rot: [0, 0, 90], material: AL, shell: 0.01, color: ORANGE },
      { type: 'box', size: [0.12, 0.5, 0.5], pos: [3.48, 0.55, 1.2], material: ST, shell: 0.006, color: DARK },
      // control: computer on the skid, link and lamp on a mast clear of the radiator
      { type: 'computer', size: [0.5, 0.6, 0.5], power_w: 300, pos: [2.15, n(skidH + 0.3), -0.6] },
      { type: 'cylinder', radius: 0.05, height: 2.2, pos: [3.15, n(skidH + 1.1), -1.3], material: AL, shell: 0.004, color: WHITE },
      { type: 'starlink', pos: [3.15, n(skidH + 2.23), -1.3] },
      { type: 'light', radius: 0.1, power_w: 30, pos: [3.15, n(skidH + 2.0), -1.62], color: ORANGE },
    ],
  };
  notes['reactor-unit'] = 'A 40 kWe fission unit on a skid: reactor and radiator (from the reactor part), berm collar, switchgear, cable stub, link mast. Stands in a 1.8 m pit; spoil is heaped against the collar.';
}

// ---------------------------------------------------------------- fold array
{
  // Six triple-junction panels hinged end to end into one 34 m row that faces
  // south (+Z) at 22 degrees, on 14 posts. For shipping the panels fold into
  // a stack and the posts and purlins lie in the 10 cm border round it, so a
  // unit packs as a 5.7 x 2.8 m slab 0.24 m thick: two stacks of eleven per pallet.
  const PW = 5.5, PD = 2.6, pitch = 5.6, tilt = 22, cy = 0.95, N = 6;
  const parts = [];
  const lowZ = 1.12, highZ = -1.12;
  const yAt = (z) => cy - z * Math.tan(tilt * D2R);         // panel plane height over z
  const southH = n(yAt(lowZ) - 0.04), northH = n(yAt(highZ) - 0.04);
  for (let i = 0; i < N; i++) {
    const x = n((i - (N - 1) / 2) * pitch);
    parts.push({ type: 'solar_panel', size: [PW, PD], tech: 'triple_junction', pos: [x, cy, 0], rot: [tilt, 0, 0],
      stowed: { pos: [0, n(0.02 + 0.04 * i), 0], rot: [0, 0, 0] } });
  }
  // purlins under each panel's centre line, stowed in the two long borders
  const lanes = [];   // [z, y] slots in the long borders, 3 high each side
  for (const z of [1.355, -1.355]) for (const y of [0.04, 0.12, 0.2]) lanes.push([z, y]);
  for (let i = 0; i < N; i++) {
    const x = n((i - (N - 1) / 2) * pitch);
    const [z, y] = lanes[i];
    parts.push({ type: 'box', size: [5.2, 0.07, 0.07], pos: [x, n(cy - 0.085), 0], material: AL, shell: 0.003, color: GREY,
      stowed: { pos: [0, y, z] } });
  }
  // posts at the seven joints, stowed lying along Z in the two short borders
  const posts = [];
  for (let j = 0; j <= N; j++) {
    const x = n((j - N / 2) * pitch);
    posts.push({ x, z: highZ, h: northH }, { x, z: lowZ, h: southH });
  }
  // fill the end borders: rows of length 2.8 at x = +-2.80, three layers each
  const rows = [];
  for (const x of [2.8, -2.8]) for (const y of [0.04, 0.12, 0.2]) rows.push({ x, y, used: 0 });
  for (const p of posts.sort((a, b) => b.h - a.h)) {
    const row = rows.find((r) => r.used + p.h <= 2.8 + 1e-9);
    if (!row) throw new Error('fold array: posts do not fit the borders');
    const zc = n(-1.4 + row.used + p.h / 2);
    row.used = n(row.used + p.h + 0.004);
    parts.push({ type: 'cylinder', radius: 0.04, height: p.h, pos: [p.x, n(p.h / 2), p.z], material: AL, shell: 0.003, color: WHITE,
      stowed: { pos: [row.x, row.y, zc], rot: [90, 0, 0] } });
  }
  // string box at the east end: one small orange accent, rides in a corner
  parts.push({ type: 'box', size: [0.07, 0.07, 0.07], pos: [n(N / 2 * pitch + 0.1), 0.6, highZ], material: AL, shell: 0.003, color: ORANGE,
    stowed: { pos: [2.68, 0.2, 1.355] } });
  designs['fold-array'] = { name: 'Fold array', kind: 'structure', parts };
  notes['fold-array'] = 'Solar row: six triple-junction panels, 34 m long at 22 degrees, on 14 posts. Folds to a 0.24 m slab; 22 ride one pallet.';
}

// ---------------------------------------------------------------- grader
{
  // Six-wheel grader-dozer. The 4 m blade is a 2.4 m centre section and two
  // 0.8 m wings that swing back beside the nose to ship. Ballast blocks are
  // sintered on Mars and bolted on (they are in the design, so the packer
  // counts them; the manifest lists them as made on site).
  const W = 0.7;
  designs.grader = {
    name: 'Grader', kind: 'vehicle', parts: [
      { type: 'box', size: [5.4, 0.55, 2.4], pos: [0, 1.0, 0], material: ST, shell: 0.008, color: WHITE },
      { type: 'box', size: [5.0, 0.25, 2.2], pos: [-0.1, 0.62, 0], material: ST, shell: 0.008, color: DARK },
      { type: 'wheel', radius: W, width: 0.5, motor_w: 9000, steer: true, pos: [2.0, W, 1.5], mirror: 'z' },
      { type: 'wheel', radius: W, width: 0.5, motor_w: 9000, pos: [0, W, 1.5], mirror: 'z' },
      { type: 'wheel', radius: W, width: 0.5, motor_w: 9000, steer: true, pos: [-2.0, W, 1.5], mirror: 'z' },
      // blade: centre and wings
      { type: 'scoop', width: 2.4, depth: 0.12, motor_w: 6000, pos: [3.35, 0.18, 0], material: ST, color: ORANGE },
      { type: 'scoop', width: 0.8, depth: 0.12, motor_w: 2000, pos: [3.35, 0.18, 1.6], material: ST, color: ORANGE, mirror: 'z',
        stowed: { pos: [3.2, 0.18, 1.38], rot: [0, 90, 0] } },
      // push arms from the frame to the blade
      { type: 'box', ...beamXY([2.5, 0.75], [3.3, 0.3], 0.85, [0.18, 0.18]), material: ST, shell: 0.008, color: ORANGE, mirror: 'z' },
      { type: 'box', size: [0.18, 0.5, 2.0], pos: [3.12, 0.55, 0], material: ST, shell: 0.008, color: DARK },
      // sintered ballast (made on Mars), battery, spoil bin
      { type: 'box', size: [1.9, 0.5, 1.8], pos: [-0.65, 1.525, 0], material: 'regolith' },
      { type: 'battery', chem: 'lfp', size: [1.3, 0.45, 1.6], pos: [1.15, 1.5, 0], color: DARK },
      { type: 'hopper', size: [1.0, 0.7, 2.0], pos: [-2.15, 1.63, 0], material: AL, shell: 0.004, color: GREY },
      // sensor head
      { type: 'box', size: [0.5, 0.35, 1.0], pos: [1.6, 1.9, 0], material: AL, shell: 0.003, color: WHITE },
      { type: 'box', size: [0.52, 0.08, 1.02], pos: [1.6, 2.1, 0], material: AL, shell: 0.003, color: ORANGE },
      ...brain([1.0, 1.82, 0.55], [1.0, 2.0, 0.55]),
      { type: 'light', radius: 0.09, power_w: 80, pos: [2.72, 1.05, 0.9], mirror: 'z' },
    ],
  };
  notes.grader = 'Six-wheel grader-dozer: grades roads, pads and district floors and pushes berms. 4 m blade; the wings swing back to ship.';
}

// ---------------------------------------------------------------- sinter paver
{
  // Microwave sinter paver on a trailing cable. The format has no part for
  // process heat, so the head's 250 kW draw rides on a `motor` part (the
  // power converter) and the magnetron head is an electronics shell, as the
  // plan did. The 4 m head folds its outer 0.8 m sections up to ship.
  designs.paver = {
    name: 'Sinter paver', kind: 'machine', parts: [
      { type: 'box', size: [4.6, 0.5, 2.4], pos: [0, 0.9, 0], material: ST, shell: 0.006, color: WHITE },
      { type: 'wheel', radius: 0.55, width: 0.45, motor_w: 4000, steer: true, pos: [1.5, 0.55, 1.45], mirror: 'z' },
      { type: 'wheel', radius: 0.55, width: 0.45, motor_w: 4000, pos: [-1.5, 0.55, 1.45], mirror: 'z' },
      // sinter head: centre and folding outer sections, hot face down
      { type: 'box', size: [1.0, 0.45, 2.4], pos: [2.85, 0.35, 0], material: 'electronics', shell: 0.02, color: DARK },
      { type: 'box', size: [1.0, 0.45, 0.8], pos: [2.85, 0.35, 1.6], material: 'electronics', shell: 0.02, color: DARK, mirror: 'z',
        stowed: { pos: [2.85, 0.975, 1.425], rot: [90, 0, 0] } },
      { type: 'box', size: [1.04, 0.08, 2.4], pos: [2.85, 0.6, 0], material: AL, shell: 0.003, color: ORANGE },
      { type: 'box', ...beamXY([2.0, 1.0], [2.6, 0.55], 0.8, [0.16, 0.16]), material: ST, shell: 0.006, color: GREY, mirror: 'z' },
      // power converter standing in for the head's 250 kW draw
      { type: 'motor', power_w: 250000, radius: 0.32, pos: [0.9, 1.4, 0.55], rot: [90, 0, 0], color: GREY },
      { type: 'battery', chem: 'lfp', size: [0.9, 0.4, 1.6], pos: [0.2, 1.35, -0.3], color: DARK },
      // trailing cable drum
      { type: 'cylinder', radius: 0.72, height: 1.4, pos: [-1.55, 1.9, 0], rot: [90, 0, 0], material: ST, shell: 0.006, color: ORANGE },
      { type: 'cylinder', radius: 0.78, height: 0.06, pos: [-1.55, 1.9, 0.73], rot: [90, 0, 0], material: ST, shell: 0.01, color: DARK, mirror: 'z' },
      { type: 'box', size: [0.3, 0.4, 0.3], pos: [-2.45, 1.0, 0], material: ST, shell: 0.006, color: DARK },
      ...brain([1.6, 1.3, -0.7], [1.6, 1.48, -0.7]),
      { type: 'light', radius: 0.09, power_w: 80, pos: [2.25, 1.05, 0.95], mirror: 'z' },
    ],
  };
  notes.paver = 'Sinter paver: bakes a 4 m strip of graded regolith into a 14 cm slab. 250 kW from a trailing cable; the head folds to 3.2 m to ship.';
}

// ---------------------------------------------------------------- cable layer
designs['cable-layer'] = {
  name: 'Cable layer', kind: 'vehicle', parts: [
    { type: 'box', size: [4.6, 0.5, 2.2], pos: [0, 0.85, 0], material: ST, shell: 0.006, color: WHITE },
    { type: 'wheel', radius: 0.6, width: 0.45, motor_w: 7000, steer: true, pos: [1.6, 0.6, 1.35], mirror: 'z' },
    { type: 'wheel', radius: 0.6, width: 0.45, motor_w: 7000, pos: [-1.6, 0.6, 1.35], mirror: 'z' },
    // plough: a narrow ripper that opens a 0.6 m slot; lifted to ship
    { type: 'scoop', width: 0.3, depth: 0.6, motor_w: 8000, pos: [3.05, 0.25, 0], material: ST, color: ORANGE,
      stowed: { pos: [3.05, 0.95, 0] } },
    { type: 'box', size: [0.75, 0.3, 0.6], pos: [2.55, 1.0, 0], material: ST, shell: 0.008, color: DARK,
      stowed: { pos: [2.55, 1.7, 0] } },
    // cable drum on a cradle; cable runs down a chute behind the plough
    { type: 'cylinder', radius: 0.8, height: 1.3, pos: [-0.6, 1.9, 0], rot: [90, 0, 0], material: ST, shell: 0.006, color: DARK },
    { type: 'cylinder', radius: 0.62, height: 1.32, pos: [-0.6, 1.9, 0], rot: [90, 0, 0], material: AL, shell: 0.004, color: ORANGE },
    { type: 'box', size: [0.25, 1.0, 0.3], pos: [-2.4, 0.75, 0], rot: [0, 0, -20], material: ST, shell: 0.006, color: GREY },
    { type: 'battery', chem: 'lfp', size: [1.0, 0.45, 1.6], pos: [1.3, 1.33, -0.1], color: DARK },
    { type: 'box', size: [0.4, 0.35, 0.8], pos: [1.85, 1.75, 0.3], material: AL, shell: 0.003, color: WHITE },
    ...brain([1.0, 1.75, 0.6], [1.0, 1.93, 0.6]),
    { type: 'light', radius: 0.09, power_w: 60, pos: [2.32, 0.95, 0.8], mirror: 'z' },
  ],
};
notes['cable-layer'] = 'Cable plough: opens a 0.6 m slot and lays power cable from its drum in one pass. The plough lifts to ship.';

// ---------------------------------------------------------------- carrier
designs.carrier = {
  name: 'Carrier', kind: 'vehicle', parts: [
    // deck sized for the middle of an 8 m pallet; the pallet overhangs
    { type: 'box', size: [6.4, 0.3, 3.0], pos: [-0.3, 1.5, 0], material: AL, shell: 0.008, color: DARK },
    { type: 'box', size: [6.0, 0.35, 0.3], pos: [-0.3, 1.2, 0.85], material: ST, shell: 0.008, color: GREY, mirror: 'z' },
    { type: 'wheel', radius: 0.7, width: 0.5, motor_w: 12000, steer: true, pos: [2.2, 0.7, 1.3], mirror: 'z' },
    { type: 'wheel', radius: 0.7, width: 0.5, motor_w: 12000, pos: [0, 0.7, 1.3], mirror: 'z' },
    { type: 'wheel', radius: 0.7, width: 0.5, motor_w: 12000, steer: true, pos: [-2.2, 0.7, 1.3], mirror: 'z' },
    { type: 'battery', chem: 'lfp', size: [3.0, 0.3, 1.6], pos: [-0.3, 1.18, 0], color: DARK },
    // nose: sensors and lamps; pallet locks on the deck
    { type: 'box', size: [0.6, 1.0, 2.6], pos: [3.25, 1.45, 0], material: AL, shell: 0.004, color: WHITE },
    { type: 'box', size: [0.62, 0.1, 2.62], pos: [3.25, 1.92, 0], material: AL, shell: 0.003, color: ORANGE },
    { type: 'box', size: [0.4, 0.15, 0.4], pos: [1.7, 1.725, 1.2], material: ST, shell: 0.006, color: ORANGE, mirror: 'z' },
    { type: 'box', size: [0.4, 0.15, 0.4], pos: [-2.3, 1.725, 1.2], material: ST, shell: 0.006, color: ORANGE, mirror: 'z' },
    ...brain([3.25, 1.05, 0.9], [3.25, 2.0, 0.6]),
    { type: 'light', radius: 0.1, power_w: 80, pos: [3.57, 1.6, 1.0], mirror: 'z' },
  ],
};
notes.carrier = 'Low flatbed: carries one 8 m pallet (up to 16.7 t with its deck) or a heavy module from the ships to the cargo yard.';

// ---------------------------------------------------------------- handler
{
  // Crane rover. The format has no arm part: the boom, stick and gripper are
  // structural boxes on a slewing turret, and the turret's slew and luff
  // drives are one 20 kW motor. Stowed, the boom lies along the deck and the
  // stick beside it; the jacks lift.
  const piv = [0.9, 2.05], boomL = 5.0, stickL = 3.6, a1 = 38, a2 = -42;
  const tip = [piv[0] + boomL * cos(a1), piv[1] + boomL * sin(a1)];
  const end = [tip[0] + stickL * cos(a2), tip[1] + stickL * sin(a2)];
  const grip = [end[0] + 0.1, end[1] - 0.35];
  designs.handler = {
    name: 'Handler', kind: 'vehicle', parts: [
      { type: 'box', size: [4.4, 0.6, 2.4], pos: [0, 0.95, 0], material: ST, shell: 0.008, color: WHITE },
      { type: 'wheel', radius: 0.6, width: 0.5, motor_w: 6000, steer: true, pos: [1.6, 0.6, 1.45], mirror: 'z' },
      { type: 'wheel', radius: 0.6, width: 0.5, motor_w: 6000, steer: true, pos: [-1.6, 0.6, 1.45], mirror: 'z' },
      // jacks at the four corners: down on Mars, lifted to ship
      { type: 'box', size: [0.25, 0.9, 0.25], pos: [2.35, 0.45, 0.95], material: ST, shell: 0.008, color: ORANGE, mirror: 'xz',
        stowed: { pos: [2.35, 1.2, 0.95] } },
      // turret, counterweight (sintered on Mars), slew and luff drive
      { type: 'cylinder', radius: 0.85, height: 0.5, pos: [0.6, 1.5, 0], material: ST, shell: 0.01, color: GREY },
      { type: 'box', size: [1.1, 0.75, 2.2], pos: [-1.65, 1.625, 0], material: 'regolith' },
      { type: 'motor', power_w: 20000, radius: 0.3, pos: [-0.35, 1.45, -0.7], color: GREY },
      { type: 'battery', chem: 'lfp', size: [0.9, 0.35, 1.0], pos: [-0.5, 1.425, 0.55], color: DARK },
      // boom, stick, wrist and gripper
      { type: 'box', ...beamXY(piv, tip, 0, [0.45, 0.45]), material: ST, shell: 0.008, color: ORANGE,
        stowed: { pos: [-0.2, 2.3, 0], rot: [0, 0, 0] } },
      { type: 'box', ...beamXY(tip, end, 0, [0.32, 0.32]), material: ST, shell: 0.008, color: ORANGE,
        stowed: { pos: [-0.3, 2.24, 0.62], rot: [0, 0, 0] } },
      { type: 'box', size: [0.45, 0.4, 0.7], pos: [n(end[0] + 0.05), n(end[1] - 0.1), 0], material: ST, shell: 0.008, color: DARK,
        stowed: { pos: [1.85, 1.5, -0.95] } },
      { type: 'box', size: [0.14, 0.75, 0.14], pos: [n(grip[0]), n(grip[1] - 0.2), 0.28], material: ST, shell: 0.008, color: GREY, mirror: 'z',
        stowed: { pos: [1.85, 1.38, 0.28], rot: [0, 0, 90] } },
      { type: 'cylinder', radius: 0.1, ...strutXY([0.2, 1.25], [2.3, 2.9]), material: SS, shell: 0.006,
        stowed: { pos: [1.35, 2.3, -0.55], rot: [0, 0, 90] } },
      { type: 'box', size: [0.25, 0.25, 0.7], pos: [0.9, 2.05, 0], material: ST, shell: 0.008, color: DARK },
      ...brain([1.7, 1.42, 0.85], [1.7, 1.6, 0.85]),
      { type: 'light', radius: 0.09, power_w: 80, pos: [2.25, 1.1, 0.5], mirror: 'z' },
    ],
  };
  notes.handler = 'Crane rover: unloads pallets from carriers, unfolds arrays, sets modules on their pads. Boom and stick from structural parts (no arm part yet); folds flat to ship.';
}

// ---------------------------------------------------------------- vehicle depot
{
  // Four charging bays under a steel frame and a fabric dust roof, 26 x 12 m.
  // The sintered floor is made on Mars and is graded ground in the layout,
  // not part of the design. Ships as a kit on one pallet.
  const parts = [];
  const xs = [-13, -6.5, 0, 6.5, 13], zs = [-6, 6], colH = 4.6;
  // columns lying in a bundle on the deck
  let k = 0;
  for (const x of xs) for (const z of zs) {
    parts.push({ type: 'cylinder', radius: 0.15, height: colH, pos: [x, colH / 2, z], material: ST, shell: 0.008, color: WHITE,
      stowed: { pos: [-1.0, 0.15, n(-1.5 + 0.32 * k++)], rot: [0, 0, 90] } });
  }
  // roof girders across the bays, in halves; stowed in the next layer
  k = 0;
  for (const x of xs) for (const z of [-3.075, 3.075]) {
    parts.push({ type: 'box', size: [0.3, 0.35, 6.15], pos: [x, 4.775, z], material: AL, shell: 0.005, color: GREY,
      stowed: { pos: [0, 0.475, n(-1.5 + 0.3 * k++ + 0.15)], rot: [0, 90, 0] } });
  }
  // eaves along the long sides
  k = 0;
  for (let b = 0; b < 4; b++) for (const z of zs) {
    parts.push({ type: 'box', size: [6.2, 0.3, 0.3], pos: [n(-9.75 + 6.5 * b), 4.45, z], material: AL, shell: 0.005, color: GREY,
      stowed: { pos: [0, 0.8, n(-1.2 + 0.3 * k++ + 0.15)] } });
  }
  // fabric roof, folded into a bale
  parts.push({ type: 'box', size: [26.6, 0.02, 12.6], pos: [0, 4.97, 0], material: 'fabric', shell: 0.001, color: WHITE,
    stowed: { pos: [-1.6, 1.25, 0], size: [2.4, 0.5, 2.4] } });
  // chargers along the back wall, one per bay, lying down to ship
  for (let b = 0; b < 4; b++) {
    parts.push({ type: 'box', size: [0.8, 1.8, 0.6], pos: [n(-9.75 + 6.5 * b), 0.9, -5.3], material: AL, shell: 0.004, color: WHITE,
      stowed: { pos: [1.4, 1.35, n(-1.05 + 0.7 * b)], rot: [0, 0, 90] } });
    parts.push({ type: 'box', size: [0.82, 0.2, 0.62], pos: [n(-9.75 + 6.5 * b), 1.6, -5.3], material: AL, shell: 0.003, color: ORANGE,
      stowed: { pos: [2.4, 1.36, n(-1.05 + 0.7 * b)], rot: [0, 0, 90] } });
    parts.push({ type: 'light', radius: 0.14, power_w: 150, pos: [n(-9.75 + 6.5 * b), 4.35, 0],
      stowed: { pos: [n(-0.2 - 0.4 * b), 1.15, -1.45] } });
  }
  // feeder switchgear at the east end, with the link and computer
  parts.push({ type: 'box', size: [1.2, 2.0, 1.6], pos: [14.2, 1.0, -4.6], material: AL, shell: 0.004, color: WHITE,
    stowed: { pos: [0.4, 1.0, 2.15], rot: [0, 90, 0] } });
  parts.push({ type: 'computer', size: [0.4, 0.5, 0.4], pos: [14.2, 2.25, -4.6], stowed: { pos: [0.4, 2.25, 2.15] } });
  parts.push({ type: 'starlink', pos: [14.2, 2.53, -4.6], stowed: { pos: [0.4, 2.53, 2.15] } });
  designs.depot = { name: 'Vehicle depot', kind: 'structure', parts };
  notes.depot = 'Charging shelter: four 100 kW-class bays under a 26 x 12 m frame and fabric dust roof. Ships as a one-pallet kit; the floor is sintered on site.';
}

// ---------------------------------------------------------------- power hub
{
  // One module of a hub (a hub is a row of them; layout2.mjs sets how many from the
  // power through it, config.mjs EST.hub). A +-10 kV DC switchboard (busbars and
  // breakers for 1,250 A, 25 MW through) and one 2.0 MW isolated SiC DC-DC converter
  // between it and the hub's 1 kV bus, 98.5% efficient at full load: 30 kW of heat.
  // The heat leaves by two gull-wing radiators, each two 4.9 x 1.58 m leaves (31 m2 in
  // all) held flat out from the eaves at 2.6 m on struts: top face to the sky, bottom to
  // the ground. Coolant at 350 K, emissivity 0.85, noon at Jezero (sky 180 K, white top
  // face absorbing 20% of 500 W/m2, ground 285 K): 978 W/m2, 30.3 kW. At night (210 K
  // sink) the same wings shed 39 kW. To ship, the four leaves stack on the roof and the
  // struts lie along the skid.
  const leaf = { type: 'box', size: [4.9, 0.04, 1.58], material: AL, shell: 0.0015, color: WHITE };
  const yL = 2.56, zIn = n(1.17 + 0.79), zOut = n(1.17 + 1.58 + 0.05 + 0.79);
  const strut = (s) => ({ type: 'cylinder', radius: 0.04, height: 2.936, pos: [0, 1.77, n(s * 2.35)], rot: [n(s * 58.4), 0, 0], material: AL, shell: 0.003, color: GREY });
  designs['power-hub'] = {
    name: 'Power hub', kind: 'structure', parts: [
      { type: 'box', size: [5.0, 0.2, 2.4], pos: [0, 0.1, 0], material: ST, shell: 0.008, color: DARK },
      { type: 'box', size: [4.6, 2.2, 2.2], pos: [0, 1.3, 0], material: AL, shell: 0.006, color: WHITE },
      // medium-frequency transformer windings and bus bars, the SiC converter stacks
      { type: 'box', size: [3.6, 1.4, 1.6], pos: [-0.3, 1.1, 0], material: 'copper', shell: 0.004, color: '#c2703d' },
      { type: 'box', size: [0.8, 0.8, 1.0], pos: [1.8, 1.0, 0], material: 'electronics', shell: 0.01, color: DARK },
      // coolant manifolds along the sides, roof band, cable glands at the east end
      { type: 'box', size: [3.6, 1.2, 0.04], pos: [-0.3, 1.3, 1.12], material: AL, shell: 0.002, color: DARK, mirror: 'z' },
      { type: 'box', size: [4.64, 0.12, 2.24], pos: [0, 2.46, 0], material: AL, shell: 0.003, color: ORANGE },
      { type: 'cylinder', radius: 0.13, height: 0.4, pos: [2.5, 0.6, -0.6], rot: [0, 0, 90], material: AL, shell: 0.006, color: ORANGE, array: { count: [1, 1, 3], step: [0, 0, 0.6] } },
      // radiator: inner and outer leaf of each wing; stacked on the roof to ship
      { ...leaf, pos: [-0.05, yL, zIn], stowed: { pos: [-0.05, 2.54, 0] } },
      { ...leaf, pos: [-0.05, yL, zOut], stowed: { pos: [-0.05, 2.582, 0] } },
      { ...leaf, pos: [-0.05, yL, -zIn], stowed: { pos: [-0.05, 2.624, 0] } },
      { ...leaf, pos: [-0.05, yL, -zOut], stowed: { pos: [-0.05, 2.666, 0] } },
      { ...strut(1), pos: [2.2, 1.77, 2.35], stowed: { pos: [0, 0.3, 1.17], rot: [0, 0, 90] } },
      { ...strut(1), pos: [-2.2, 1.77, 2.35], stowed: { pos: [0, 0.4, 1.17], rot: [0, 0, 90] } },
      { ...strut(-1), pos: [2.2, 1.77, -2.35], stowed: { pos: [0, 0.3, -1.17], rot: [0, 0, 90] } },
      { ...strut(-1), pos: [-2.2, 1.77, -2.35], stowed: { pos: [0, 0.4, -1.17], rot: [0, 0, 90] } },
      // control inside the cabinet; the link on the roof beside the leaf stack
      { type: 'computer', size: [0.4, 0.3, 0.4], pos: [-1.9, 1.95, 0.5] },
      { type: 'starlink', pos: [-1.2, 2.55, -0.99] },
      { type: 'light', radius: 0.1, power_w: 40, pos: [2.32, 2.2, 0.8] },
    ],
  };
}
notes['power-hub'] = 'Hub module: a +-10 kV DC switchboard and a 2.0 MW converter to the 1 kV bus (98.5%), with 31 m2 of gull-wing radiator for its 30 kW of heat. A hub is a row of them.';

// ---------------------------------------------------------------- feed bin
{
  // Ground-level receiving bin with a grizzly; haulers tip into it from the
  // side. Its conveyor lifts the feed into the regolith intake. Stowed, the
  // conveyor lies flat on the grizzly and its legs fold under it.
  const c0 = [2.0, 0.9], c1 = [7.4, 3.3];
  designs['feed-bin'] = {
    name: 'Feed bin', kind: 'structure', parts: [
      { type: 'box', size: [4.4, 0.2, 3.2], pos: [0, 0.1, 0], material: ST, shell: 0.008, color: DARK },
      { type: 'hopper', size: [4.0, 1.4, 3.0], pos: [0, 0.9, 0], material: ST, shell: 0.008, color: GREY },
      { type: 'box', size: [4.0, 0.08, 0.08], pos: [0, 1.64, -1.2], material: ST, shell: 0.006, color: DARK, array: { count: [1, 1, 5], step: [0, 0, 0.6] } },
      { type: 'box', size: [4.06, 0.15, 3.06], pos: [0, 1.15, 0], material: ST, shell: 0.006, color: ORANGE },
      { type: 'box', ...beamXY(c0, c1, 0, [0.3, 0.9]), material: AL, shell: 0.004, color: WHITE,
        stowed: { pos: [0, 1.83, 0], rot: [0, 0, 0] } },
      { type: 'cylinder', radius: 0.25, height: 1.0, pos: [7.5, 3.35, 0], rot: [90, 0, 0], material: ST, shell: 0.006, color: DARK,
        stowed: { pos: [-1.6, 2.23, 0.95], rot: [0, 0, 90] } },
      { type: 'cylinder', radius: 0.07, height: 3.1, pos: [6.6, 1.55, 0.35], material: ST, shell: 0.005, color: WHITE, mirror: 'z',
        stowed: { pos: [0, 2.05, 0.6], rot: [0, 0, 90] } },
      { type: 'motor', power_w: 3000, radius: 0.18, pos: [7.5, 3.35, 0.65], rot: [90, 0, 0],
        stowed: { pos: [1.6, 2.23, 0.95], rot: [90, 0, 0] } },
      ...brain([-1.9, 0.5, 1.75], [-1.9, 0.78, 1.75]),
      { type: 'light', radius: 0.1, power_w: 40, pos: [-2.1, 1.35, -1.6] },
    ],
  };
  notes['feed-bin'] = 'Receiving bin at ground level with a conveyor up to the regolith intake: haulers tip into it from the side. Holds about 16 m3.';
}

// ---------------------------------------------------------------- beacon
{
  // Off-grid: an LED marker (5 W, dark hours only), a 3 W controller with a local radio
  // to the landing-zone hub (an antenna, not a Starlink terminal: 45 W would empty it),
  // a 0.8 m2 silicon panel at 60 degrees to the equator and a 10.2 kWh LFP pack. Planted
  // charged on sol 3 with the panel 30% dusty and never cleaned, the pack's usable 8.2 kWh
  // never falls below 1.4 kWh at Korolev (twenty-hour nights and a low sun until about
  // sol 70) and stays nearly full at Jezero over the programme. The panel hangs along
  // the mast to ship.
  const parts = [
    { type: 'cylinder', radius: 0.07, height: 5.5, pos: [0, 3.25, 0], material: AL, shell: 0.004, color: WHITE },
    { type: 'box', size: [0.36, 0.4, 0.36], pos: [0, 0.3, 0], material: AL, shell: 0.004, color: GREY },
    { type: 'battery', chem: 'lfp', size: [0.34, 0.34, 0.34], pos: [0, 0.76, 0], color: DARK },
    { type: 'sphere', radius: 0.25, pos: [0, 5.5, 0], material: AL, shell: 0.002, color: WHITE },
    { type: 'cylinder', radius: 0.26, height: 0.1, pos: [0, 5.5, 0], material: AL, shell: 0.002, color: ORANGE },
    { type: 'solar_panel', size: [0.8, 1.0], tech: 'silicon', pos: [0, 4.2, 0.33], rot: [60, 0, 0],
      stowed: { pos: [0, 4.2, 0.1], rot: [90, 0, 0] } },
    { type: 'computer', size: [0.12, 0.2, 0.12], power_w: 3, pos: [0, 5.86, 0] },
    { type: 'antenna', radius: 0.18, pos: [0, 6.02, 0] },
    { type: 'light', radius: 0.12, power_w: 5, pos: [0, 6.2, 0], color: ORANGE },
  ];
  for (const a of [0, 120, 240]) {
    const s = strutXY([0.08, 1.3], [1.0, 0.03]);
    const p = polar(s.pos[0], a, s.pos[1]);
    parts.push({ type: 'cylinder', radius: 0.035, height: s.height, pos: p, rot: [0, -a, s.rot[2]], material: AL, shell: 0.003, color: GREY,
      stowed: { pos: polar(0.135, a, 2.05), rot: [0, 0, 0] } });
  }
  designs.beacon = { name: 'Beacon', kind: 'structure', parts };
  notes.beacon = 'Landing-zone beacon: marker light, lidar target ball, radio, a 0.8 m2 panel and a 10 kWh battery on a tripod mast; runs off-grid through the programme at both sites.';
}

// ---------------------------------------------------------------- cable reel
{
  // Two drums of insulated aluminium cable on one axle and stand. The wound
  // conductor is the orange drum body (a thick aluminium shell); its mass is
  // what the site's cable links need, checked by tools/content/fleet.mjs.
  // On Mars it stands on its stand; to ship, the drums lie flat on the skid
  // and the axle and posts ride on top.
  const parts = [{ type: 'box', size: [3.2, 0.15, 2.0], pos: [0, 0.075, 0], material: ST, shell: 0.006, color: DARK }];
  for (const x of [-0.75, 0.75]) {
    const sx = x < 0 ? -1.35 : 1.35;
    parts.push({ type: 'cylinder', radius: 1.15, height: 0.95, pos: [x, 1.45, 0], rot: [0, 0, 90], material: AL, shell: 0.08, color: ORANGE,
      stowed: { pos: [sx, 0.725, 0], rot: [0, 0, 0] } });
    for (const s of [-1, 1]) parts.push({ type: 'cylinder', radius: 1.28, height: 0.05, pos: [n(x + s * 0.5), 1.45, 0], rot: [0, 0, 90], material: AL, shell: 0.006, color: DARK,
      stowed: { pos: [sx, n(0.725 + s * 0.5), 0], rot: [0, 0, 0] } });
  }
  // stand: a centre post and two end posts carrying the axle
  for (const x of [-1.5, 0, 1.5]) parts.push({ type: 'box', size: [0.18, 1.3, 0.4], pos: [x, 0.8, 0], material: ST, shell: 0.006, color: GREY,
    stowed: { pos: [0, 1.35, n(x * 0.5)], rot: [0, 0, 90] } });
  parts.push({ type: 'cylinder', radius: 0.07, height: 3.2, pos: [0, 1.45, 0], rot: [0, 0, 90], material: ST, shell: 0.01, color: GREY,
    stowed: { pos: [0, 1.57, 0], rot: [0, 0, 90] } });
  designs['cable-reel'] = { name: 'Cable reel', kind: 'structure', parts };
  notes['cable-reel'] = 'Two drums of insulated aluminium power cable on a stand; ships with the drums laid flat. Conductor mass matches the cable runs.';
}

// ---------------------------------------------------------------- tanks
// One shape for both: a horizontal tank on two saddles that rides a pallet, shipped
// empty. A tank farm is a row of them on a shared manifold. A cryogen on Mars needs
// insulation that the 6 mbar CO2 cannot get into: the stainless vessel (2.12 m across,
// 20.3 m3) sits inside 14 cm of closed-cell foam under a thin skin, which keeps the
// module to the 2.4 m a pallet's 2.72 m load height allows. The foam (k about 0.012
// W/m K in Mars CO2, EST) lets in about 0.58 kW at LOX's 90 K and 0.45 kW at methane's
// 112 K against a 220 K day-night mean; a cryocooler on each tank takes it out (COP 0.12
// and 0.135 from a 320 K warm end, EST: a quarter of Carnot), drawing 5 and 3.5 kW. Its
// radiator, a 4.8 x 2.1 m panel standing over the tank on Mars and hung on the north
// side to ship, sheds 5.8 kW by day at 320 K (two faces, emissivity 0.85, 260 K).
// (The foam's mass is carried as 2 cm of the game's insulation, 300 kg/m3.)
function tankModule(name, contents, band, coolerW) {
  const R = 1.2, L = 6.8, y = 0.3 + R, Rv = 1.06;
  return {
    name, kind: 'structure', parts: [
      { type: 'tank', radius: Rv, height: n(L - 0.28), pos: [0, y, 0], rot: [0, 0, 90], material: SS, shell: 0.006, contents, fill: 0, color: WHITE },
      { type: 'cylinder', radius: R, height: L, pos: [0, y, 0], rot: [0, 0, 90], material: 'insulation', shell: 0.02, color: WHITE },
      { type: 'box', size: [0.5, 0.75, 2.2], pos: [-2.2, 0.375, 0], material: ST, shell: 0.01, color: DARK, mirror: 'x' },
      { type: 'cylinder', radius: 1.21, height: 0.4, pos: [-1.0, y, 0], rot: [0, 0, 90], material: SS, shell: 0.004, color: band },
      { type: 'cylinder', radius: 1.21, height: 0.4, pos: [1.0, y, 0], rot: [0, 0, 90], material: SS, shell: 0.004, color: GREY },
      // manifold stub and valve box on the south side, vent on top
      { type: 'box', size: [0.6, 0.7, 0.3], pos: [0, 0.35, 1.3], material: AL, shell: 0.004, color: GREY },
      { type: 'cylinder', radius: 0.09, height: 0.6, pos: [0, 0.9, 1.3], material: SS, shell: 0.004 },
      { type: 'cylinder', radius: 0.1, height: 0.3, pos: [3.55, n(y + 0.5), 0], rot: [0, 0, 90], material: SS, shell: 0.004, color: band },
      // cryocooler beside the valve box, its radiator over the tank
      { type: 'motor', power_w: coolerW, radius: 0.2, pos: [1.2, 0.45, 1.3], rot: [90, 0, 0], color: GREY },
      { type: 'computer', size: [0.3, 0.3, 0.3], power_w: 50, pos: [-0.75, 0.35, 1.3] },
      { type: 'starlink', size: [0.3, 0.26], pos: [-0.75, 0.53, 1.3] },
      { type: 'box', size: [4.8, 2.1, 0.04], pos: [0, 3.8, 0], material: AL, shell: 0.0015, color: DARK,
        stowed: { pos: [0, 1.36, -1.45] } },
      { type: 'light', radius: 0.07, power_w: 10, pos: [-3.45, n(y + 0.6), 0] },
    ],
  };
}
designs['tank-lox'] = tankModule('Oxygen tank module', 'oxygen', ICE, 5000);
notes['tank-lox'] = 'Liquid-oxygen tank, 20.3 m3 inside 14 cm of foam, 2.4 x 6.8 m on saddles, with a 5 kW cryocooler and its radiator. Ships empty on one pallet; modules stand in a row on a shared manifold.';
designs['tank-ch4'] = tankModule('Methane tank module', 'methane', ORANGE, 3500);
notes['tank-ch4'] = 'Liquid-methane tank, same shell as the oxygen module (20.3 m3), with a 3.5 kW cryocooler. Ships empty on one pallet.';

// ---------------------------------------------------------------- regolith plant modules
// Three modules on 6.4 x 2.8 m skids that bolt end to end, west to east:
// intake (screen), kiln, condenser. The feed bin's conveyor discharges into
// the intake hopper. Kiln heat has no part type: its draw rides on the kiln
// drive `motor`, as the plan carried it.
const skid = (len = 6.4, w = 2.8) => ({ type: 'box', size: [len, 0.25, w], pos: [0, 0.125, 0], material: AL, shell: 0.008, color: DARK });
designs['regolith-intake'] = {
  name: 'Regolith plant: intake', kind: 'machine', parts: [
    skid(),
    { type: 'hopper', size: [2.2, 1.3, 2.4], pos: [-1.95, 0.9, 0], material: ST, shell: 0.008, color: GREY },
    { type: 'box', size: [2.6, 0.9, 2.2], pos: [0.65, 1.25, 0], rot: [0, 0, -8], material: ST, shell: 0.006, color: WHITE },
    { type: 'box', size: [2.64, 0.1, 2.24], pos: [0.65, 1.72, 0], rot: [0, 0, -8], material: ST, shell: 0.004, color: ORANGE },
    { type: 'box', size: [0.4, 0.6, 2.0], pos: [0.65, 0.55, 0], material: ST, shell: 0.006, color: DARK, array: { count: [2, 1, 1], step: [1.6, 0, 0] } },
    { type: 'motor', power_w: 8000, radius: 0.22, pos: [0.65, 0.6, 1.3], rot: [90, 0, 0] },
    { type: 'box', ...beamXY([2.0, 1.0], [3.15, 2.1], 0, [0.2, 0.8]), material: AL, shell: 0.004, color: GREY },
    { type: 'box', size: [0.8, 0.7, 0.9], pos: [-2.6, 0.6, -1.0], material: ST, shell: 0.006, color: DARK },
    ...brain([2.5, 0.6, -1.05], [2.5, 1.05, -1.05], [0.5, 0.7, 0.5]),
    { type: 'light', radius: 0.11, power_w: 60, pos: [-0.5, 2.0, -1.05] },
  ],
};
notes['regolith-intake'] = 'Regolith plant, module 1 of 3: intake hopper and screen; takes feed from the feed bin and passes fines to the kiln.';
designs['regolith-kiln'] = {
  name: 'Regolith plant: kiln', kind: 'machine', parts: [
    skid(),
    { type: 'cylinder', radius: 1.0, height: 5.4, pos: [0, 1.45, 0], rot: [0, 0, 91.5], material: SS, shell: 0.02 },
    { type: 'cylinder', radius: 1.12, height: 0.28, pos: [-1.5, 1.45, 0], rot: [0, 0, 91.5], material: ST, shell: 0.02, color: DARK, array: { count: [2, 1, 1], step: [3.0, -0.08, 0] } },
    { type: 'box', size: [0.55, 0.3, 2.2], pos: [-1.5, 0.4, 0], material: ST, shell: 0.01, color: GREY, array: { count: [2, 1, 1], step: [3.0, 0, 0] } },
    // feed and discharge hoods
    { type: 'box', size: [0.45, 2.1, 2.3], pos: [-2.9, 1.3, 0], material: ST, shell: 0.006, color: WHITE },
    { type: 'box', size: [0.45, 2.3, 2.3], pos: [2.9, 1.4, 0], material: ST, shell: 0.006, color: WHITE },
    { type: 'box', size: [0.47, 0.25, 2.32], pos: [2.9, 2.3, 0], material: ST, shell: 0.004, color: ORANGE },
    // drive and heaters: 60 kW carried on one motor part
    { type: 'motor', power_w: 60000, radius: 0.3, pos: [0, 0.6, 1.25], rot: [90, 0, 0] },
    { type: 'box', size: [1.2, 0.8, 0.6], pos: [1.2, 0.65, -1.0], material: 'electronics', shell: 0.008, color: DARK },
    ...brain([-1.0, 0.55, -1.15], [2.9, 2.65, 0.6]),
    { type: 'light', radius: 0.11, power_w: 60, pos: [2.9, 2.6, -0.8] },
  ],
};
notes['regolith-kiln'] = 'Regolith plant, module 2 of 3: rotary kiln that bakes the water out of the feed. 60 kW for drive and heat on one motor part (no heater part yet).';
designs['regolith-condenser'] = {
  name: 'Regolith plant: condenser', kind: 'machine', parts: [
    skid(),
    // condenser column stands on Mars, lies down along the skid to ship
    { type: 'cylinder', radius: 0.7, height: 4.2, pos: [-2.0, 2.35, -0.6], material: SS, shell: 0.008, color: WHITE,
      stowed: { pos: [-0.9, 0.95, -0.6], rot: [0, 0, 90] } },
    { type: 'cylinder', radius: 0.73, height: 0.3, pos: [-2.0, 3.6, -0.6], material: SS, shell: 0.004, color: ORANGE,
      stowed: { pos: [-2.15, 0.98, -0.6], rot: [0, 0, 90] } },
    // water buffer tank (ships empty) and the heat exchanger under the radiator
    { type: 'tank', radius: 0.6, height: 3.0, pos: [1.3, 0.85, 0.8], rot: [0, 0, 90], material: SS, shell: 0.005, contents: 'water', fill: 0, color: WHITE },
    { type: 'box', size: [1.8, 1.5, 1.2], pos: [2.2, 1.0, -0.6], material: ST, shell: 0.006, color: GREY },
    // radiator: the condenser runs at about 1.3 bar (its compressor), so the vapour
    // condenses near 380 K and the radiator works at a 360 K mean. Two 2.1 x 3.6 m leaves
    // side by side in one plane over the exchanger (two faces each, emissivity 0.85, 260 K
    // by day: 1,178 W/m2) shed 17.8 kW: Korolev's kiln rate (5.1 g/s of water: 11.5 kW to
    // condense, 2 kW to cool the vapour, 4 kW from the compressor) with Jezero's 3.75 g/s
    // under it. Laid flat side by side to ship.
    { type: 'box', size: [2.1, 3.6, 0.06], pos: [-0.02, 3.6, -0.6], material: AL, shell: 0.002, color: DARK,
      stowed: { pos: [-0.02, 1.79, 0], rot: [90, 0, 0] } },
    { type: 'box', size: [2.1, 3.6, 0.06], pos: [2.13, 3.6, -0.6], material: AL, shell: 0.002, color: DARK,
      stowed: { pos: [2.13, 1.79, 0], rot: [90, 0, 0] } },
    { type: 'motor', power_w: 4000, radius: 0.18, pos: [-1.4, 0.45, 1.0], rot: [90, 0, 0] },
    ...brain([-2.7, 0.45, 0.9], [-2.7, 0.65, 0.9]),
    { type: 'light', radius: 0.11, power_w: 60, pos: [3.0, 0.5, 1.25] },
  ],
};
notes['regolith-condenser'] = 'Regolith plant, module 3 of 3: condenses the kiln vapour into water at about 1.3 bar; column and its 15 m2 radiator fold down to ship.';

// ---------------------------------------------------------------- propellant plant modules
// Three modules, west to east: electrolyser, Sabatier reactor, liquefier.
// Electrolysis has no part type either: its draw rides on a motor part.
designs['prop-electrolyser'] = {
  name: 'Propellant plant: electrolyser', kind: 'machine', parts: [
    skid(),
    { type: 'cylinder', radius: 0.75, height: 4.0, pos: [-0.6, 1.05, -0.45], rot: [0, 0, 90], material: SS, shell: 0.012, color: WHITE },
    { type: 'cylinder', radius: 0.78, height: 0.2, pos: [-0.6, 1.05, -0.45], rot: [0, 0, 90], material: SS, shell: 0.004, color: ORANGE, array: { count: [3, 1, 1], step: [1.3, 0, 0] } },
    { type: 'cylinder', radius: 0.35, height: 1.9, pos: [2.2, 1.2, -0.55], material: SS, shell: 0.008, array: { count: [1, 1, 2], step: [0, 0, 1.15] } },
    { type: 'box', size: [1.6, 1.6, 0.9], pos: [-1.6, 1.05, 0.85], material: AL, shell: 0.004, color: WHITE },
    { type: 'motor', power_w: 60000, radius: 0.3, pos: [0.6, 0.6, 0.9], rot: [90, 0, 0] },
    { type: 'box', size: [1.0, 1.2, 0.8], pos: [0.6, 0.85, 0.95], material: 'electronics', shell: 0.008, color: DARK },
    // radiator canopy on four posts: the stack turns 60 kW into 1.2 kg/h of hydrogen
    // (47 kW at its higher heating value) and 12.7 kW of heat at about 350 K. At a 340 K
    // mean the 17.9 m2 canopy sheds 14 kW at noon (top face to a 180 K sky, absorbing 20%
    // of 500 W/m2; bottom face to 290 K ground and plant), emissivity 0.85.
    { type: 'box', size: [6.4, 0.04, 2.8], pos: [0, 2.64, 0], material: AL, shell: 0.0015, color: WHITE },
    { type: 'cylinder', radius: 0.04, height: 2.37, pos: [3.1, 1.435, 1.3], material: AL, shell: 0.003, color: GREY, mirror: 'xz' },
    ...brain([-2.75, 0.55, 0.9], [-1.6, 2.69, 0.85]),
    { type: 'light', radius: 0.11, power_w: 60, pos: [2.9, 2.3, 1.1] },
  ],
};
notes['prop-electrolyser'] = 'Propellant plant, module 1 of 3: splits water into hydrogen and oxygen, 1.2 kg H2 an hour. Its 60 kW stack load rides on a motor part (no electrolyser part); a radiator canopy takes its 13 kW of heat.';
designs['prop-sabatier'] = {
  name: 'Propellant plant: Sabatier', kind: 'machine', parts: [
    skid(),
    // reactor column stands on Mars, lies down along the skid to ship
    { type: 'cylinder', radius: 0.8, height: 4.6, pos: [-1.3, 2.55, -0.5], material: SS, shell: 0.012, color: WHITE,
      stowed: { pos: [-0.75, 1.05, -0.5], rot: [0, 0, 90] } },
    { type: 'cylinder', radius: 0.83, height: 0.35, pos: [-1.3, 4.2, -0.5], material: SS, shell: 0.004, color: ORANGE,
      stowed: { pos: [-2.4, 1.08, -0.5], rot: [0, 0, 90] } },
    // CO2 capture beds and compressor
    { type: 'cylinder', radius: 0.42, height: 1.9, pos: [2.5, 1.2, -0.85], material: AL, shell: 0.006, color: GREY, array: { count: [1, 1, 2], step: [0, 0, 1.0] } },
    { type: 'box', size: [1.4, 1.2, 1.0], pos: [0.9, 0.85, 0.85], material: AL, shell: 0.004, color: WHITE },
    { type: 'box', size: [1.42, 0.12, 1.02], pos: [0.9, 1.5, 0.85], material: AL, shell: 0.003, color: DARK },
    // CO2 compressor: 6.6 kg/h of CO2 (2.75 kg per kg of methane at the electrolyser's
    // 2.4 kg/h) from 6 mbar to about 3 bar is 0.26 MJ/kg isothermal, so about 1 kW at 50%;
    // 3 kW covers it with the recycle and the bed blowers. (It was 20 kW.) Its heat leaves
    // by a half canopy over the beds (8.4 m2 at 330 K: 5.5 kW at noon); the Sabatier
    // reaction's own 6.9 kW leaves the reactor column, which runs near 570 K.
    { type: 'motor', power_w: 3000, radius: 0.2, pos: [-0.6, 0.55, 0.95], rot: [90, 0, 0] },
    { type: 'box', size: [3.0, 0.04, 2.8], pos: [1.7, 2.64, 0], material: AL, shell: 0.0015, color: WHITE },
    { type: 'cylinder', radius: 0.04, height: 2.37, pos: [3.15, 1.435, 1.3], material: AL, shell: 0.003, color: GREY, mirror: 'z' },
    { type: 'cylinder', radius: 0.04, height: 2.37, pos: [1.75, 1.435, 1.3], material: AL, shell: 0.003, color: GREY, mirror: 'z' },
    ...brain([-2.75, 0.55, 0.95], [1.7, 2.69, 0.85]),
    { type: 'light', radius: 0.11, power_w: 60, pos: [3.0, 0.6, 1.2] },
  ],
};
notes['prop-sabatier'] = 'Propellant plant, module 2 of 3: CO2 capture beds, a 3 kW compressor and the Sabatier reactor (CO2 + 4 H2 to methane and water), 2.4 kg CH4 an hour. Column lies down to ship.';
designs['prop-liquefier'] = {
  name: 'Propellant plant: liquefier', kind: 'machine', parts: [
    skid(),
    { type: 'sphere', radius: 0.8, pos: [-1.9, 1.05, 0.5], material: SS, shell: 0.008 },
    { type: 'box', size: [2.0, 1.4, 1.2], pos: [0.4, 0.95, 0.6], material: AL, shell: 0.004, color: WHITE },
    { type: 'motor', power_w: 10000, radius: 0.22, pos: [2.0, 0.55, 0.9], rot: [90, 0, 0] },
    // radiator: the cryocooler's 10 kW and the ~1.7 kW it lifts from 9.6 kg/h of oxygen and
    // 2.4 kg/h of methane leave from a 320 K warm end. Two 4.4 x 2.4 m panels one above the
    // other in one plane (they stood face to face 0.6 m apart, and so mostly saw each other):
    // 21.1 m2, two faces, emissivity 0.85, 570 W/m2 against 260 K by day: 12.0 kW. Laid flat to ship.
    { type: 'box', size: [4.4, 2.4, 0.06], pos: [0.1, 2.95, -0.75], material: AL, shell: 0.003, color: DARK,
      stowed: { pos: [0.1, 1.9, -0.25], rot: [90, 0, 0] } },
    { type: 'box', size: [4.4, 2.4, 0.06], pos: [0.1, 5.37, -0.75], material: AL, shell: 0.003, color: DARK,
      stowed: { pos: [0.1, 1.97, -0.25], rot: [90, 0, 0] } },
    { type: 'box', size: [0.15, 1.6, 0.15], pos: [-2.0, 0.95, -0.75], material: AL, shell: 0.004, color: GREY, array: { count: [3, 1, 1], step: [2.1, 0, 0] } },
    { type: 'cylinder', radius: 0.1, height: 5.6, pos: [0, 0.55, -0.95], rot: [0, 0, 90], material: SS, shell: 0.004, color: ORANGE },
    ...brain([2.75, 0.55, -0.9], [0.4, 1.75, 0.6]),
    { type: 'light', radius: 0.11, power_w: 60, pos: [-2.9, 0.6, 1.2] },
  ],
};
notes['prop-liquefier'] = 'Propellant plant, module 3 of 3: cryocooler, buffer sphere and radiator that liquefy oxygen and methane for the tank farm.';

// ---------------------------------------------------------------- pallet decks
// Not cargo: the ships' own pallets, left in the cargo yard once unloaded.
// An 8 m aluminium honeycomb disc, 0.15 m thick, 1.26 t (shared/constants.js
// PALLET), stacked ten high.
designs['pallet-stack'] = {
  name: 'Pallet decks', kind: 'structure', parts: [
    { type: 'cylinder', radius: 4, height: 0.15, pos: [0, 0.075, 0], material: AL, shell: 0.0046, color: GREY, array: { count: [1, 10, 1], step: [0, 0.15, 0] } },
    { type: 'cylinder', radius: 4.02, height: 0.04, pos: [0, 0.13, 0], material: AL, shell: 0.002, open: true, color: ORANGE, array: { count: [1, 10, 1], step: [0, 0.15, 0] } },
  ],
};
notes['pallet-stack'] = 'Ten empty 8 m pallet decks stacked in the cargo yard after unloading (not cargo: the ships\' own pallets).';

// ---------------------------------------------------------------- data centre (replaces the gen.mjs one)
{
  // Six racks of 9.4 kW (56.25 kW of compute) in an open-fronted shelter, as before. Every
  // watt leaves as heat: 56.4 kW with the link. Racks are cold-plate cooled; the loop
  // carries the heat at a 335 K radiator mean (coolant about 65 C out, 58 C back) to a
  // radiator sail: seven 4.8 x 2.6 m panels on a mast over the roof, edge-on to the
  // neighbouring units (they stand on a 5 m pitch, so the sails of a row are one plane)
  // and facing the avenue and the other row. Two-sided, emissivity 0.85, against 260 K
  // by day (a vertical panel sees half sky, half sunlit ground): 773 W/m2. The faces
  // toward the other row 13.4 m off see its sails over about a quarter of their view,
  // so 87.4 m2 x 0.875 x 773 = 59 kW by day (and 78 kW against 210 K at night). To ship,
  // the panels stack flat on the roof and the mast sections lie on top.
  const n7 = 7, pw = 4.8, ph = 2.6, pt = 0.06, y0 = 2.8, stack0 = 2.775, zS = 0.31;
  const parts = [
    { type: 'box', size: [2.6, 0.3, 5.4], pos: [0, 0.15, 0], material: ST, shell: 0.008, color: DARK },
    // six racks in an open-fronted shelter, faces toward +X
    { type: 'computer', size: [0.9, 2.1, 0.62], pos: [-0.1, 1.35, -1.8], array: { count: [1, 1, 6], step: [0, 0, 0.72] } },
    { type: 'box', size: [0.12, 2.3, 5.0], pos: [-0.95, 1.45, 0], material: AL, shell: 0.003, color: WHITE },
    { type: 'box', size: [2.0, 2.3, 0.12], pos: [0, 1.45, 2.44], material: AL, shell: 0.003, color: WHITE, mirror: 'z' },
    { type: 'box', size: [2.66, 0.14, 5.4], pos: [0.03, 2.67, 0], material: AL, shell: 0.003, color: WHITE },
    { type: 'box', size: [2.7, 0.1, 0.5], pos: [0.03, 2.67, 2.2], material: AL, shell: 0.003, color: ORANGE },
    { type: 'starlink', size: [0.9, 0.6], pos: [0.9, 2.85, -2.4] },
  ];
  for (let i = 0; i < n7; i++) {
    parts.push({ type: 'box', size: [pw, ph, pt], pos: [0, n(y0 + ph / 2 + i * 2.62), 0], material: AL, shell: 0.0015, color: i === n7 - 1 ? ORANGE : WHITE,
      stowed: { pos: [0, n(stack0 + i * 0.062), zS], rot: [90, 0, 90] } });
    parts.push({ type: 'cylinder', radius: 0.1, height: 2.62, pos: [0, n(y0 + 1.31 + i * 2.62), -0.15], material: AL, shell: 0.004, color: GREY,
      stowed: { pos: [n(-0.66 + i * 0.22), n(stack0 + n7 * 0.062 + 0.07), zS], rot: [90, 0, 0] } });
  }
  designs['data-centre'] = { name: 'Data centre', kind: 'structure', parts };
  notes['data-centre'] = 'Six racks, 56 kW of compute, under a 21 m radiator sail (87 m2, 335 K) that rejects their heat by day; the sail stacks on the roof to ship.';
}

// ---------------------------------------------------------------- lamp post (replaces the gen.mjs one)
{
  // A 60 W street lamp on the avenue's lighting circuit (1 kV, off the main hub, in the
  // feeder trench along the verge). The old post ran from its own 0.63 m2 panel: at most
  // 63 W at an ideal noon, about 0.3 kWh a sol, against 0.72 kWh a 12 h night, and
  // nothing at all through a Korolev winter. It keeps a small LFP pack (0.9 kWh, one
  // night at full power to 80% depth) so a cut circuit does not darken the avenue. The
  // arm, head and lamp fold along the pole to ship.
  designs['lamp-post'] = {
    name: 'Lamp post', kind: 'structure', parts: [
      { type: 'cylinder', radius: 0.32, height: 0.35, pos: [0, 0.175, 0], material: 'regolith' },
      { type: 'cylinder', radius: 0.07, radius_top: 0.05, height: 5.6, pos: [0, 3.15, 0], material: AL, shell: 0.004, color: WHITE },
      { type: 'box', size: [1.3, 0.07, 0.07], pos: [0.55, 5.85, 0], material: AL, color: WHITE, stowed: { pos: [0.14, 5.2, 0], rot: [0, 0, 90] } },
      { type: 'box', size: [0.55, 0.1, 0.34], pos: [1.0, 5.76, 0], material: AL, shell: 0.003, color: DARK, stowed: { pos: [-0.16, 5.45, 0], rot: [0, 0, 90] } },
      { type: 'light', radius: 0.2, power_w: 60, pos: [1.0, 5.6, 0], stowed: { pos: [0, 6.17, 0] } },
      { type: 'cylinder', radius: 0.1, height: 0.3, pos: [0, 4.6, 0], material: AL, shell: 0.003, color: ORANGE },
      { type: 'battery', chem: 'lfp', size: [0.12, 0.24, 0.12], pos: [0, 0.75, 0], color: DARK },
      // junction box where the lighting circuit comes up out of the trench
      { type: 'box', size: [0.2, 0.3, 0.16], pos: [0.2, 0.55, 0], material: AL, shell: 0.003, color: GREY },
    ],
  };
  notes['lamp-post'] = 'Street lamp, 60 W, on the avenue lighting circuit with a one-night backup battery; arm and head fold along the pole to ship.';
}

// ---------------------------------------------------------------- write
function stringify(d) {
  const parts = d.parts.map((p) => '    ' + JSON.stringify(p).replace(/":/g, '": ').replace(/,"/g, ', "').replace(/^\{/, '{ ').replace(/\}$/, ' }').replace(/\[([^\[\]]*)\]/g, (m, a) => '[' + a.split(',').join(', ') + ']'));
  return `{\n  "format": "adf/0",\n  "name": ${JSON.stringify(d.name)},\n  "kind": ${JSON.stringify(d.kind)},\n  "parts": [\n${parts.join(',\n')}\n  ]\n}\n`;
}
let bad = 0;
for (const [slug, d] of Object.entries(designs)) {
  if (only.length && !only.includes(slug)) continue;
  const text = stringify(d);
  const s = computeDesign(JSON.parse(text));
  if (!s.ok) { bad++; console.log('INVALID', slug, s.errors.join('; ')); }
  else if (s.warnings.length) console.log('warn', slug, s.warnings.join('; '));
  fs.writeFileSync(path.join(dir, slug + '.json'), text);
}
fs.writeFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'notes-v2.json'), JSON.stringify(notes, null, 1) + '\n');
console.log('wrote', (only.length ? only : Object.keys(designs)).length, 'designs', bad ? `(${bad} invalid)` : '');
export { designs, notes };
