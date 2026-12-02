#!/usr/bin/env node
// Writes the Season 0 designs into content/season0/. The JSON files are the
// deliverable; this script exists because radial legs and tilted struts are
// easier to get right with trigonometry than by hand.
//   node tools/content/gen.mjs            write every design
//   node tools/content/gen.mjs starship   write only the named ones
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../content/season0');
const only = process.argv.slice(2);

// One palette for the whole base.
const WHITE = '#f1ece1';   // painted and insulated surfaces
const ORANGE = '#ff7a45';  // one accent per object
const DARK = '#2b2d31';    // panels, radiators, frames
const GREY = '#8d9197';    // secondary metal
// bare metal is the stainless default (#c9ccd1), left unset

const D2R = Math.PI / 180;
const n = (v) => Math.round(v * 1000) / 1000;
const sin = (d) => Math.sin(d * D2R), cos = (d) => Math.cos(d * D2R);
/** Point at radius R and bearing a (degrees, from +X toward +Z). */
const polar = (R, a, y) => [n(R * cos(a)), y, n(R * sin(a))];
/** A straight strut between two points in the vertical plane at bearing a.
 *  Returns pos, rot and length for a cylinder (axis Y). */
function strut(a, r0, y0, r1, y1) {
  const dr = r1 - r0, dy = y1 - y0;
  return { pos: polar((r0 + r1) / 2, a, n((y0 + y1) / 2)), rot: [0, -a, n(-Math.atan2(dr, dy) / D2R)], height: n(Math.hypot(dr, dy)) };
}

const designs = {};

// ---------------------------------------------------------------- starship
{
  // Starship V3 upper stage, landed. Frame: tiles (windward) face -X, the
  // bare steel lee side with the bay door faces +X, flaps stand on +Z and -Z.
  // z below is height above the skirt edge, as in the public measurements;
  // Y(z) adds the leg clearance.
  //
  // From sources (SpaceX, Wikipedia, the spacecraft-models/starship
  // dimensions file measured from photos of Ship 39): 52.1 m tall, 9 m
  // across, 3.97 mm rings, tangent-ogive nose starting 38.4 m up with radius
  // 4.0 m at 43.3 m and 2.2 m at 48.6 m, aft flaps 180 degrees apart and
  // 17 m tip to tip, forward flaps hinged about 98 degrees round from the
  // windward centreline and leaning 14 degrees further to the lee, tiles to
  // 105 degrees either side on the barrel and 128 degrees on the nose with
  // the step 39.5 m up, raceways 15 degrees either side of the lee
  // centreline, three vacuum Raptors (2.4 m exit) round three sea-level ones
  // (1.3 m exit), heat shield about 10.5 t, sea-level Raptor 1,720 kg fitted.
  // Not from sources: legs, cargo door and lift (see below).
  const R = 4.5, G = 1.9, TOP = 52.1, NOSE0 = 38.4, STEP = 39.5;
  const Y = (z) => n(z + G);
  const skin = { material: 'stainless', shell: 0.004 };
  const tube = (z0, z1, more) => ({ type: 'cylinder', radius: R, height: n(z1 - z0), pos: [0, Y((z0 + z1) / 2), 0], ...skin, ...more });

  // Nose: tangent ogive, slightly longer than the nose so a round cap can
  // close it at 52.1 m. The cap is a ball that touches the last cone
  // tangentially: its centre sits a little below the top of that cone.
  const L = 14.1, rho = (R * R + L * L) / (2 * R);
  const rAt = (h) => Math.sqrt(rho * rho - h * h) - (rho - R);
  const ball = (h) => { const tan = h / Math.sqrt(rho * rho - h * h), r = rAt(h); return { base: h - r * tan, radius: r * Math.hypot(1, tan) }; };
  let lo = 11, hi = 13.7;
  for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2, b = ball(m); if (b.base + b.radius > TOP - NOSE0) hi = m; else lo = m; }
  const capH = lo, cap = ball(capH), cuts = [STEP - NOSE0, 3.4, 5.6, 7.7, 9.6, 11.2, 12.4, capH];
  const rCut = cuts.map((h, i) => (i ? rAt(h) : R));

  // Heat shield. The format has no half shell, so the tiles are a second
  // tube of slightly larger radius set off-centre toward the windward side:
  // it stands 18 cm proud on the windward centreline and dips back under the
  // steel at the tile line. Half of it is hidden inside the hull, so the
  // wall is thinned until the whole tube weighs what the real half shield does.
  // Round parts are drawn as 28 flats, so the line can only fall on the edge
  // of a flat: 102.9 degrees on the barrel and 128.6 on the nose, both inside
  // the error of the measured 105 and 128. Aiming between two flats keeps
  // each one clearly above or below the steel (no flicker from far away).
  const tiles = { material: 'insulation', shell: 0.025, open: true, color: DARK };
  const PROUD = 0.18;
  const wrap = (deg) => { const k = -cos(deg), d = PROUD / (1 + k); return { d: n(d), t: n(d * k) }; };
  const wb = wrap(102.86), wn = wrap(128.57);
  // Round the aft flap roots the black reaches further (measured about 126
  // degrees), so the wide wrap is used again up to the top of the hinge fairing.
  const AFT = 16.6;

  const nose = [];
  for (let i = 1; i < cuts.length; i++) {
    const h0 = cuts[i - 1], h1 = cuts[i], r0 = rCut[i - 1], r1 = rCut[i], y = Y(NOSE0 + (h0 + h1) / 2), height = n(h1 - h0);
    const tip = i === cuts.length - 1;   // the tip is tiled all round
    nose.push({ type: 'cylinder', radius: n(r0), radius_top: n(r1), height, pos: [0, y, 0], ...skin, open: true, ...(tip ? { color: DARK } : {}) });
    if (!tip) nose.push({ type: 'cylinder', radius: n(r0 + wn.t), radius_top: n(r1 + wn.t), height, pos: [-wn.d, y, 0], ...tiles });
  }

  // Forward flap: a flat plate in a vertical plane that leans 22 degrees from
  // the flap axis toward the lee and passes 0.75 m from the ship's axis, so
  // it meets the nose along the measured hinge line. Tiled face to windward,
  // bare steel to the lee.
  const A = 22, e = [sin(A), cos(A)], nrm = [cos(A), -sin(A)], OFF = -0.751;
  const onFlap = (u, z, c) => [n(c * nrm[0] + u * e[0]), Y(z), n(c * nrm[1] + u * e[1])];
  const fwd = (th, c, more) => [
    { type: 'box', size: [4.5, 1.1, th], pos: onFlap(5.55, 43.85, c), rot: [0, 90 + A, 0], ...more, mirror: 'z' },
    { type: 'wedge', size: [5.8, 4.2, th], pos: onFlap(4.9, 46.5, c), rot: [0, 90 + A, 0], ...more, mirror: 'z' },
    { type: 'wedge', size: [4, 0.9, th], pos: onFlap(5.8, 42.85, c), rot: [0, 90 + A, 180], ...more, mirror: 'z' },
  ];

  // Legs. No Mars leg has flown. These follow the Starship HLS renders
  // (legs that fold down out of housings on the aft skirt onto wide pads)
  // and the six short legs of the SN8 to SN15 test ships, widened for rough
  // ground. Four, on the diagonals, to clear the aft flaps and the lift.
  const leg = (a, more) => [
    { type: 'cylinder', radius: 0.28, ...strut(a, 7.2, 0.35, 4.45, Y(4.6)), material: 'stainless', shell: 0.012, ...more },
    { type: 'cylinder', radius: 0.18, ...strut(a, 7.0, 0.45, 4.45, Y(0.5)), material: 'stainless', shell: 0.01, color: GREY, ...more },
    { type: 'cylinder', radius: 1.0, height: 0.3, pos: polar(7.3, a, 0.15), material: 'stainless', shell: 0.01, color: GREY, ...more },
  ];
  const housing = (a, color) => ({ type: 'box', size: [0.5, 6.4, 0.9], pos: polar(4.58, a, Y(3.6)), rot: [0, -a, 0], material: 'stainless', shell: 0.004, ...(color ? { color } : {}), mirror: 'z' });

  // Raptor bells, open at the exit and level with the skirt edge. The wall
  // is thick enough to carry the whole engine's mass (about 1.7 t sea level,
  // 2.1 t vacuum), since the powerhead is out of sight.
  const rvac = (a, more) => ({ type: 'cylinder', radius: 1.2, radius_top: 0.3, height: 3, pos: polar(2.9, a, Y(1.5)), material: 'stainless', shell: 0.018, open: true, color: DARK, ...more });
  const rsl = (a, more) => ({ type: 'cylinder', radius: 0.65, radius_top: 0.2, height: 1.9, pos: polar(0.85, a, Y(0.95)), material: 'stainless', shell: 0.041, open: true, color: DARK, ...more });

  designs.starship = {
    name: 'Starship', kind: 'structure', parts: [
      // hull, bottom to top: open skirt, engine bay (engine shield below, aft
      // dome above), oxygen tank, methane tank (common and forward domes),
      // payload bay
      tube(0, 1.3, { open: true }),
      tube(1.3, 6),
      tube(6, 21.5, { open: true }),
      tube(21.5, 32.9),
      tube(32.9, STEP, { open: true }),
      { type: 'cylinder', radius: n(R + wn.t), height: AFT, pos: [-wn.d, Y(AFT / 2), 0], ...tiles },
      { type: 'cylinder', radius: n(R + wb.t), height: n(STEP - AFT), pos: [-wb.d, Y((AFT + STEP) / 2), 0], ...tiles },
      ...nose,
      { type: 'hemisphere', radius: n(cap.radius), pos: [0, Y(NOSE0 + cap.base), 0], ...skin, color: DARK },

      // aft flaps, tiled on both faces: plate, swept leading edge, hinge fairing and its cap
      { type: 'box', size: [0.5, 7.6, 4.2], pos: [0, Y(4.8), 6.4], material: 'stainless', shell: 0.006, color: DARK, mirror: 'z' },
      { type: 'wedge', size: [4.2, 6.4, 0.5], pos: [0, Y(11.8), 6.4], rot: [0, 90, 0], material: 'stainless', shell: 0.006, color: DARK, mirror: 'z' },
      { type: 'cylinder', radius: 0.42, height: 14.2, pos: [0, Y(7.9), 4.55], material: 'stainless', shell: 0.006, color: DARK, mirror: 'z' },
      { type: 'cylinder', radius: 0.42, radius_top: 0.05, height: 1.6, pos: [0, Y(15.8), 4.55], material: 'stainless', shell: 0.006, color: DARK, mirror: 'z' },

      ...fwd(0.2, OFF + 0.075, { material: 'stainless', shell: 0.005 }),
      ...fwd(0.15, OFF - 0.1, { material: 'insulation', color: DARK }),

      // raceways down the lee side
      { type: 'box', size: [0.22, 30.6, 0.6], pos: polar(4.56, 15, Y(17.7)), rot: [0, -15, 0], material: 'stainless', shell: 0.003, mirror: 'z' },

      ...leg(45, { mirror: 'xz' }),
      housing(45), housing(135, DARK),

      rvac(180), rvac(60, { mirror: 'z' }),
      rsl(0), rsl(120, { mirror: 'z' }),

      // Cargo door and lift: not flown hardware. After the HLS lift: the
      // door folds into the bay, two beams swing out above it and lower a
      // platform on two cables. The hull cannot be cut, so the open doorway is a
      // dark liner ring set off-centre until it shows through the lee side,
      // 4 m wide.
      { type: 'cylinder', radius: 4.045, height: 4.5, pos: [0.515, Y(35.75), 0], material: 'aluminum', shell: 0.002, open: true, color: DARK },
      { type: 'box', size: [3.6, 0.3, 0.25], pos: [6.0, Y(38.3), 1.25], material: 'aluminum', shell: 0.006, color: GREY, mirror: 'z' },
      { type: 'cylinder', radius: 0.02, height: n(Y(38.15) - 0.45), pos: [7.5, n((Y(38.15) + 0.45) / 2), 1.25], material: 'steel', color: GREY, mirror: 'z' },
      { type: 'box', size: [3.2, 0.2, 3], pos: [6.4, 0.35, 0], material: 'aluminum', shell: 0.005, color: ORANGE },
      { type: 'box', size: [3.2, 1, 0.06], pos: [6.4, 0.95, 1.47], material: 'aluminum', shell: 0.004, color: GREY, mirror: 'z' },
      { type: 'wedge', size: [1.6, 0.45, 2.6], pos: [8.8, 0.225, 0], rot: [0, 180, 0], material: 'aluminum', shell: 0.005, color: GREY },
      { type: 'light', radius: 0.14, power_w: 150, pos: [7.6, Y(38.05), 1.25], mirror: 'z' },
    ],
  };
}

// ---------------------------------------------------------------- habitat
designs.habitat = {
  name: 'Habitat module', kind: 'structure', parts: [
    // pressure hull lying on its side: 6 m across, with coned ends
    { type: 'cylinder', radius: 3, height: 8.4, pos: [0, 3.3, 0], rot: [0, 0, 90], material: 'aluminum', shell: 0.015, color: WHITE },
    { type: 'cylinder', radius: 3, radius_top: 1.7, height: 1.5, pos: [4.95, 3.3, 0], rot: [0, 0, -90], material: 'aluminum', shell: 0.015, color: WHITE, mirror: 'x' },
    // deck inside (mass only, hidden)
    { type: 'box', size: [8, 0.1, 4.4], pos: [0, 1.3, 0], material: 'aluminum', shell: 0.004 },
    // cradle and skids
    { type: 'box', size: [0.5, 1.5, 4.4], pos: [-3, 0.75, 0], material: 'steel', shell: 0.006, color: DARK, array: { count: [3, 1, 1], step: [3, 0, 0] } },
    { type: 'box', size: [8, 0.3, 0.3], pos: [0, 0.15, 2.0], material: 'steel', shell: 0.006, color: DARK, mirror: 'z' },
    // portholes
    { type: 'cylinder', radius: 0.4, height: 0.14, pos: [-3.3, 3.3, 2.95], rot: [90, 0, 0], material: 'glass', color: DARK, array: { count: [4, 1, 1], step: [2.2, 0, 0] }, mirror: 'z' },
    // stripe
    { type: 'cylinder', radius: 3.05, height: 0.36, pos: [3.98, 3.3, 0], rot: [0, 0, 90], material: 'aluminum', shell: 0.003, color: ORANGE },
    // airlock on the +X end, door and ramp
    { type: 'cylinder', radius: 1.25, height: 2.2, pos: [6.4, 2.85, 0], rot: [0, 0, 90], material: 'aluminum', shell: 0.012, color: WHITE },
    { type: 'cylinder', radius: 0.95, height: 0.1, pos: [7.52, 2.85, 0], rot: [0, 0, 90], material: 'aluminum', shell: 0.01, color: DARK },
    { type: 'wedge', size: [2.4, 1.75, 1.5], pos: [8.7, 0.875, 0], rot: [0, 180, 0], material: 'aluminum', shell: 0.005, color: GREY },
    { type: 'light', radius: 0.12, power_w: 60, pos: [7.55, 4.25, 0] },
    // radiator on the roof
    { type: 'box', size: [5.5, 0.1, 1.7], pos: [-0.8, 6.62, 0], material: 'aluminum', shell: 0.004, color: DARK },
    { type: 'cylinder', radius: 0.08, height: 0.5, pos: [-3, 6.4, 0], material: 'aluminum', array: { count: [3, 1, 1], step: [2.2, 0, 0] } },
    // life support: water and oxygen
    { type: 'tank', radius: 0.55, height: 2.4, pos: [-6.4, 1.5, 0.75], material: 'aluminum', shell: 0.005, contents: 'water', fill: 0.8, color: WHITE },
    { type: 'tank', radius: 0.55, height: 2.4, pos: [-6.4, 1.5, -0.75], material: 'aluminum', shell: 0.005, contents: 'oxygen', fill: 0.5, color: GREY },
    { type: 'box', size: [1.3, 0.3, 2.8], pos: [-6.4, 0.15, 0], material: 'steel', shell: 0.006, color: DARK },
    { type: 'starlink', size: [1.2, 0.8], pos: [3.0, 6.5, 0], rot: [0, 0, -12] },
  ],
};

// ---------------------------------------------------------------- greenhouse
designs['greenhouse'] = {
  name: 'Greenhouse dome', kind: 'structure', parts: [
    { type: 'cylinder', radius: 3.75, height: 1.0, pos: [0, 0.5, 0], material: 'aluminum', shell: 0.01, color: WHITE },
    { type: 'hemisphere', radius: 3.7, pos: [0, 1.0, 0], material: 'polycarbonate', shell: 0.025 },
    // hoops
    { type: 'cylinder', radius: n(3.7 * cos(28) + 0.06), height: 0.12, pos: [0, n(1 + 3.7 * sin(28)), 0], material: 'aluminum', shell: 0.004, color: WHITE },
    { type: 'cylinder', radius: n(3.7 * cos(56) + 0.06), height: 0.12, pos: [0, n(1 + 3.7 * sin(56)), 0], material: 'aluminum', shell: 0.004, color: WHITE },
    { type: 'cylinder', radius: 0.55, height: 0.35, pos: [0, 4.75, 0], material: 'aluminum', shell: 0.004, color: ORANGE },
    // planting beds inside (hidden until domes can be drawn clear)
    { type: 'cylinder', radius: 3.3, height: 0.5, pos: [0, 1.25, 0], material: 'hdpe', shell: 0.01, color: '#7c9a5b' },
    { type: 'light', radius: 0.25, power_w: 4000, pos: [0, 3.6, 0], color: '#ffd9f0' },
    // airlock
    { type: 'box', size: [1.8, 2.3, 1.7], pos: [4.3, 1.15, 0], material: 'aluminum', shell: 0.008, color: WHITE },
    { type: 'box', size: [0.08, 1.9, 1.1], pos: [5.22, 1.0, 0], material: 'aluminum', shell: 0.006, color: DARK },
    { type: 'light', radius: 0.1, power_w: 40, pos: [5.25, 2.15, 0] },
  ],
};

// ---------------------------------------------------------------- solar array
designs['solar-array'] = {
  name: 'Solar array', kind: 'structure', parts: [
    // five rows tilted 22 degrees toward +Z (south when rot_y = 0)
    { type: 'solar_panel', size: [16, 4.2], tech: 'silicon', pos: [0, 1.8, -13], rot: [22, 0, 0], array: { count: [1, 1, 5], step: [0, 0, 6.5] } },
    { type: 'cylinder', radius: 0.11, height: 1.7, pos: [-5, 0.85, -13], material: 'aluminum', shell: 0.004, array: { count: [2, 1, 5], step: [10, 0, 6.5] } },
    // cable tray and inverter
    { type: 'box', size: [0.3, 0.12, 27.5], pos: [-8.4, 0.2, 0.2], material: 'aluminum', shell: 0.003, color: GREY },
    { type: 'box', size: [1.0, 1.5, 1.4], pos: [-8.4, 0.75, 14.4], material: 'aluminum', shell: 0.004, color: WHITE },
    { type: 'box', size: [1.04, 0.25, 1.44], pos: [-8.4, 1.2, 14.4], material: 'aluminum', shell: 0.003, color: ORANGE },
  ],
};

// ---------------------------------------------------------------- polar solar tower
designs['solar-tower'] = {
  name: 'Polar solar tower', kind: 'structure', parts: [
    // three upright faces: the polar summer sun circles low, all day
    ...[90, 210, 330].map((a) => ({ type: 'solar_panel', size: [3.6, 10], tech: 'silicon', pos: polar(1.04, a, 7), rot: [-90, 0, n(-a - 90)] })),
    { type: 'cylinder', radius: 0.16, radius_top: 0.12, height: 12.4, pos: [0, 6.2, 0], material: 'aluminum', shell: 0.006, color: WHITE },
    { type: 'cylinder', radius: 0.06, ...strut(30, 2.3, 0.2, 0.1, 2.6), material: 'aluminum', shell: 0.004, color: GREY },
    { type: 'cylinder', radius: 0.06, ...strut(150, 2.3, 0.2, 0.1, 2.6), material: 'aluminum', shell: 0.004, color: GREY },
    { type: 'cylinder', radius: 0.06, ...strut(270, 2.3, 0.2, 0.1, 2.6), material: 'aluminum', shell: 0.004, color: GREY },
    { type: 'cylinder', radius: 0.5, height: 0.25, pos: [0, 12.5, 0], material: 'aluminum', shell: 0.004, color: ORANGE },
    { type: 'light', radius: 0.12, power_w: 30, pos: [0, 12.75, 0], color: ORANGE },
  ],
};

// ---------------------------------------------------------------- battery bank
designs['battery-bank'] = {
  name: 'Battery bank', kind: 'structure', parts: [
    { type: 'box', size: [7.2, 0.3, 1.9], pos: [0, 0.15, 0], material: 'steel', shell: 0.004, color: DARK },
    { type: 'battery', chem: 'lfp', size: [1.0, 1.8, 0.7], pos: [-2.9, 1.2, 0.3], color: DARK, array: { count: [5, 1, 1], step: [1.15, 0, 0] } },
    { type: 'box', size: [6.0, 2.0, 0.12], pos: [-0.6, 1.3, -0.3], material: 'aluminum', shell: 0.003, color: WHITE },
    { type: 'box', size: [7.2, 0.12, 1.9], pos: [0, 2.42, 0], material: 'aluminum', shell: 0.003, color: WHITE },
    // switchgear
    { type: 'box', size: [1.0, 1.9, 1.2], pos: [2.95, 1.25, 0.1], material: 'aluminum', shell: 0.004, color: WHITE },
    { type: 'box', size: [1.04, 0.3, 1.24], pos: [2.95, 1.75, 0.1], material: 'aluminum', shell: 0.003, color: ORANGE },
    // cooling fins on the roof
    // fins fold flat onto the roof to ship (2.72 m pallet height)
    { type: 'box', size: [0.06, 0.7, 1.5], pos: [-2.9, 2.83, 0], material: 'aluminum', color: DARK, array: { count: [6, 1, 1], step: [0.9, 0, 0] }, stowed: { pos: [-2.9, 2.51, 0], rot: [0, 0, 90] } },
  ],
};

// ---------------------------------------------------------------- regolith plant
{
  const conv = { x0: -4.4, y0: 1.5, x1: 0.1, y1: 4.1 };
  const len = Math.hypot(conv.x1 - conv.x0, conv.y1 - conv.y0), ang = Math.atan2(conv.y1 - conv.y0, conv.x1 - conv.x0) / D2R;
  designs['regolith-plant'] = {
    name: 'Regolith plant', kind: 'machine', parts: [
      { type: 'box', size: [13.6, 0.35, 3.8], pos: [0.2, 0.175, 0], material: 'steel', shell: 0.01, color: DARK },
      // feed hopper at ground height: haulers tip into it
      { type: 'hopper', size: [2.8, 1.3, 3.0], pos: [-5.0, 1.0, 0], material: 'steel', shell: 0.008, color: GREY },
      // conveyor up to the kiln
      { type: 'box', size: [n(len), 0.25, 1.0], pos: [n((conv.x0 + conv.x1) / 2), n((conv.y0 + conv.y1) / 2), 0], rot: [0, 0, n(ang)], material: 'steel', shell: 0.006, color: DARK },
      { type: 'box', size: [0.25, 2.3, 1.2], pos: [-2.0, 1.5, 0], material: 'steel', shell: 0.006, color: GREY },
      { type: 'box', size: [1.1, 1.0, 1.3], pos: [0.45, 3.75, 0], material: 'steel', shell: 0.006, color: WHITE },
      // rotary kiln, sloping gently toward the furnace
      { type: 'cylinder', radius: 1.15, height: 5.2, pos: [2.6, 2.55, 0], rot: [0, 0, 93], material: 'stainless', shell: 0.02 },
      { type: 'cylinder', radius: 1.32, height: 0.3, pos: [1.2, 2.62, 0], rot: [0, 0, 93], material: 'steel', shell: 0.02, color: DARK, array: { count: [2, 1, 1], step: [2.8, -0.14, 0] } },
      { type: 'box', size: [0.6, 1.3, 2.8], pos: [1.2, 0.95, 0], material: 'steel', shell: 0.01, color: GREY, array: { count: [2, 1, 1], step: [2.8, 0, 0] } },
      // sinter furnace and its stack
      { type: 'cylinder', radius: 1.3, height: 4.4, pos: [5.6, 2.55, 0], material: 'steel', shell: 0.015, color: WHITE },
      { type: 'cylinder', radius: 1.34, height: 0.5, pos: [5.6, 4.0, 0], material: 'steel', shell: 0.004, color: ORANGE },
      { type: 'cylinder', radius: 0.35, height: 2.0, pos: [5.6, 5.5, 0], material: 'stainless', shell: 0.006 },
      // bricks coming out
      { type: 'box', size: [0.9, 0.5, 1.2], pos: [6.45, 0.6, -1.15], material: 'regolith', array: { count: [1, 2, 1], step: [0, 0.52, 0] } },
      { type: 'box', size: [0.9, 0.5, 1.2], pos: [6.45, 0.6, 1.15], material: 'regolith' },
      // drive
      { type: 'motor', power_w: 60000, radius: 0.3, pos: [2.6, 0.85, 1.5], rot: [0, 0, 90] },
      { type: 'computer', size: [0.5, 1.5, 0.9], pos: [-2.9, 1.1, -1.35] },
      { type: 'starlink', size: [0.9, 0.6], pos: [0.45, 4.37, 0] },
      { type: 'light', radius: 0.12, power_w: 80, pos: [-0.2, 4.0, 0] },
    ],
  };
}

// ---------------------------------------------------------------- propellant plant
designs['propellant-plant'] = {
  name: 'Propellant plant', kind: 'machine', parts: [
    { type: 'box', size: [10, 0.35, 3.4], pos: [0, 0.175, 0], material: 'steel', shell: 0.01, color: DARK },
    // Sabatier reactor, electrolyser, liquefier: three columns
    { type: 'cylinder', radius: 0.9, height: 5.6, pos: [-3.6, 3.15, 0.3], material: 'stainless', shell: 0.012, color: WHITE },
    { type: 'cylinder', radius: 0.94, height: 0.45, pos: [-3.6, 5.0, 0.3], material: 'stainless', shell: 0.004, color: ORANGE },
    { type: 'cylinder', radius: 0.7, height: 4.2, pos: [-1.5, 2.45, 0.3], material: 'stainless', shell: 0.012, color: WHITE },
    { type: 'cylinder', radius: 0.7, height: 3.0, pos: [0.3, 1.85, 0.3], material: 'stainless', shell: 0.012 },
    // compressor house
    { type: 'box', size: [2.4, 2.0, 2.4], pos: [2.4, 1.35, 0], material: 'aluminum', shell: 0.006, color: WHITE },
    { type: 'motor', power_w: 90000, radius: 0.3, pos: [2.4, 1.1, 1.3], rot: [90, 0, 0] },
    // buffer sphere
    { type: 'sphere', radius: 0.85, pos: [4.2, 1.5, 0.3], material: 'stainless', shell: 0.008 },
    { type: 'cylinder', radius: 0.4, height: 0.7, pos: [4.2, 0.6, 0.3], material: 'steel', shell: 0.008, color: DARK },
    // pipe run
    { type: 'cylinder', radius: 0.1, height: 8.2, pos: [0.3, 0.75, -1.3], rot: [0, 0, 90], material: 'stainless', shell: 0.004, array: { count: [1, 2, 1], step: [0, 0.3, 0] } },
    // radiator: the liquefier has to dump its heat somewhere
    { type: 'box', size: [6.4, 3.4, 0.08], pos: [-0.9, 3.4, -1.3], material: 'aluminum', shell: 0.003, color: DARK },
    { type: 'cylinder', radius: 0.07, height: 1.5, pos: [-3.6, 1.05, -1.3], material: 'aluminum', array: { count: [3, 1, 1], step: [2.7, 0, 0] } },
    { type: 'computer', size: [0.5, 1.5, 0.9], pos: [-4.5, 1.1, -1.1] },
    { type: 'starlink', size: [0.9, 0.6], pos: [2.4, 2.47, 0] },
    { type: 'light', radius: 0.12, power_w: 80, pos: [-3.6, 6.05, 0.3] },
  ],
};

// ---------------------------------------------------------------- ice rig
designs['ice-rig'] = {
  name: 'Ice rig', kind: 'machine', parts: [
    { type: 'box', size: [6.9, 0.3, 3.4], pos: [1.55, 0.15, 0], material: 'steel', shell: 0.01, color: DARK },
    // derrick
    { type: 'cylinder', radius: 0.1, ...strut(45, 2.05, 0.3, 0.55, 11), material: 'steel', shell: 0.006, color: WHITE, mirror: 'xz' },
    { type: 'box', size: [2.3, 0.12, 2.3], pos: [0, 4.1, 0], material: 'aluminum', shell: 0.004, color: GREY },
    { type: 'box', size: [1.55, 0.12, 1.55], pos: [0, 7.6, 0], material: 'aluminum', shell: 0.004, color: GREY },
    { type: 'box', size: [1.3, 0.6, 1.3], pos: [0, 11.2, 0], material: 'steel', shell: 0.006, color: ORANGE },
    { type: 'starlink', size: [0.9, 0.6], pos: [0, 11.62, 0] },
    { type: 'light', radius: 0.14, power_w: 100, pos: [0.72, 11.2, 0], mirror: 'x' },
    // hot-water drill string and its drive head
    { type: 'cylinder', radius: 0.13, height: 10.6, pos: [0, 5.6, 0], material: 'stainless', shell: 0.008 },
    { type: 'motor', power_w: 45000, pos: [0, 9.2, 0] },
    { type: 'cylinder', radius: 0.45, height: 0.5, pos: [0, 0.55, 0], material: 'steel', shell: 0.01, color: GREY },
    // boiler and pump
    { type: 'cylinder', radius: 0.5, height: 2.0, pos: [-1.2, 1.3, 1.1], material: 'stainless', shell: 0.008, color: WHITE },
    { type: 'computer', size: [0.5, 1.3, 0.9], pos: [-1.3, 0.95, -1.1] },
    // insulated melt-water tank
    { type: 'tank', radius: 1.25, height: 3.6, pos: [3.1, 1.95, 0], rot: [0, 0, 90], material: 'stainless', shell: 0.005, contents: 'water', fill: 0.6, color: WHITE },
    { type: 'box', size: [0.4, 0.9, 2.2], pos: [2.2, 0.75, 0], material: 'steel', shell: 0.008, color: DARK, array: { count: [2, 1, 1], step: [1.8, 0, 0] } },
    { type: 'cylinder', radius: 0.08, height: 1.5, pos: [1.1, 1.0, 0], rot: [0, 0, 90], material: 'hdpe', shell: 0.01, color: ORANGE },
  ],
};

// ---------------------------------------------------------------- tanks
designs['tank-oxygen'] = {
  name: 'Oxygen tank', kind: 'structure', parts: [
    { type: 'tank', radius: 2.8, height: 12, pos: [0, 7.3, 0], material: 'stainless', shell: 0.006, contents: 'oxygen', fill: 0.4, color: WHITE },
    { type: 'cylinder', radius: 2.1, height: 2.4, pos: [0, 1.2, 0], material: 'steel', shell: 0.012, color: DARK },
    { type: 'cylinder', radius: 2.85, height: 0.6, pos: [0, 9.2, 0], material: 'stainless', shell: 0.004, color: GREY },
    // fill line and vent
    { type: 'cylinder', radius: 0.12, height: 9.6, pos: [2.95, 5.4, 0], material: 'stainless', shell: 0.004 },
    { type: 'cylinder', radius: 0.3, height: 0.5, pos: [0, 13.45, 0], material: 'stainless', shell: 0.004 },
    { type: 'box', size: [0.7, 0.9, 0.9], pos: [3.0, 0.45, 0], material: 'aluminum', shell: 0.004, color: GREY },
    { type: 'light', radius: 0.12, power_w: 40, pos: [0, 13.8, 0] },
  ],
};

designs['tank-methane'] = {
  name: 'Methane tanks', kind: 'structure', parts: [
    { type: 'tank', radius: 1.7, height: 11, pos: [0, 2.35, 1.85], rot: [0, 0, 90], material: 'stainless', shell: 0.005, contents: 'methane', fill: 0.4, color: WHITE, mirror: 'z' },
    { type: 'box', size: [0.5, 1.5, 6.0], pos: [-3.4, 0.75, 0], material: 'steel', shell: 0.01, color: DARK, array: { count: [3, 1, 1], step: [3.4, 0, 0] } },
    { type: 'cylinder', radius: 1.74, height: 0.5, pos: [3.2, 2.35, 1.85], rot: [0, 0, 90], material: 'stainless', shell: 0.004, color: ORANGE, mirror: 'z' },
    // manifold
    { type: 'cylinder', radius: 0.12, height: 3.7, pos: [5.75, 2.35, 0], rot: [90, 0, 0], material: 'stainless', shell: 0.004 },
    { type: 'box', size: [0.6, 1.0, 0.8], pos: [5.75, 1.7, 0], material: 'aluminum', shell: 0.004, color: GREY },
    { type: 'cylinder', radius: 0.08, height: 1.3, pos: [5.75, 0.65, 0], material: 'stainless', shell: 0.004 },
  ],
};

// ---------------------------------------------------------------- data centre
designs['data-centre'] = {
  name: 'Data centre', kind: 'structure', parts: [
    { type: 'box', size: [2.6, 0.3, 5.4], pos: [0, 0.15, 0], material: 'steel', shell: 0.008, color: DARK },
    // six racks in an open-fronted shelter, faces toward +X
    { type: 'computer', size: [0.9, 2.1, 0.62], pos: [-0.1, 1.35, -1.8], array: { count: [1, 1, 6], step: [0, 0, 0.72] } },
    { type: 'box', size: [0.12, 2.3, 5.0], pos: [-0.95, 1.45, 0], material: 'aluminum', shell: 0.003, color: WHITE },
    { type: 'box', size: [2.0, 2.3, 0.12], pos: [0, 1.45, 2.44], material: 'aluminum', shell: 0.003, color: WHITE, mirror: 'z' },
    // roof trimmed so the whole unit is 2.70 m deep: it rides a pallet on its back
    { type: 'box', size: [2.66, 0.14, 5.4], pos: [0.03, 2.67, 0], material: 'aluminum', shell: 0.003, color: WHITE },
    { type: 'box', size: [2.7, 0.1, 0.5], pos: [0.03, 2.67, 2.2], material: 'aluminum', shell: 0.003, color: ORANGE },
    // radiator wings: every watt of compute leaves as heat
    { type: 'box', size: [0.07, 2.3, 4.6], pos: [-0.62, 3.75, 0], rot: [0, 0, 24], material: 'aluminum', shell: 0.003, color: DARK },
    { type: 'box', size: [0.07, 2.3, 4.6], pos: [0.42, 3.75, 0], rot: [0, 0, -24], material: 'aluminum', shell: 0.003, color: DARK },
    { type: 'starlink', size: [0.9, 0.6], pos: [0.9, 2.85, -2.1] },
  ],
};

// ---------------------------------------------------------------- comms mast
designs['comms-mast'] = {
  name: 'Comms mast', kind: 'structure', parts: [
    { type: 'cylinder', radius: 0.9, height: 0.4, pos: [0, 0.2, 0], material: 'regolith' },
    { type: 'cylinder', radius: 0.22, radius_top: 0.1, height: 14, pos: [0, 7.4, 0], material: 'aluminum', shell: 0.006, color: WHITE },
    { type: 'cylinder', radius: 0.07, ...strut(0, 2.6, 0.15, 0.15, 4.6), material: 'aluminum', shell: 0.004, color: GREY },
    { type: 'cylinder', radius: 0.07, ...strut(120, 2.6, 0.15, 0.15, 4.6), material: 'aluminum', shell: 0.004, color: GREY, mirror: 'z' },
    // high-gain dish to orbit, relay dish to the other site
    { type: 'antenna', radius: 1.5, pos: [0.75, 9.6, 0], rot: [0, 0, -52] },
    { type: 'box', size: [0.9, 0.14, 0.14], pos: [0.35, 9.3, 0], material: 'aluminum', color: GREY },
    { type: 'antenna', radius: 0.7, pos: [-0.45, 12.1, 0], rot: [0, 0, 75] },
    { type: 'cylinder', radius: 0.27, height: 0.5, pos: [0, 6.2, 0], material: 'aluminum', shell: 0.003, color: ORANGE },
    // whips and beacon
    { type: 'box', size: [0.08, 0.08, 2.6], pos: [0, 13.6, 0], material: 'aluminum', color: GREY },
    { type: 'cylinder', radius: 0.025, height: 1.8, pos: [0, 14.5, 1.25], material: 'cfrp', mirror: 'z' },
    { type: 'light', radius: 0.14, power_w: 30, pos: [0, 14.55, 0], color: ORANGE },
    { type: 'computer', size: [0.5, 0.9, 0.5], pos: [0.5, 0.85, 0.45] },
    { type: 'starlink', size: [0.9, 0.6], pos: [-0.3, 13.75, 0] },
  ],
};

// ---------------------------------------------------------------- landing pad
designs['landing-pad'] = {
  name: 'Landing pad', kind: 'structure', parts: [
    // sintered in place: a 14 cm slab set into the ground with a wearing
    // course on top. Layers step 4-5 cm so they never fight for depth.
    { type: 'cylinder', radius: 18.2, height: 0.14, pos: [0, 0.01, 0], material: 'regolith', color: '#9a5a41' },
    { type: 'cylinder', radius: 17, height: 0.04, pos: [0, 0.1, 0], material: 'regolith' },
    // target ring and approach marks, inlaid in lighter fines
    { type: 'cylinder', radius: 6.4, height: 0.05, pos: [0, 0.145, 0], material: 'regolith', color: WHITE },
    { type: 'cylinder', radius: 5.7, height: 0.05, pos: [0, 0.195, 0], material: 'regolith' },
    { type: 'box', size: [5, 0.05, 0.7], pos: [13.2, 0.145, 0], material: 'regolith', color: ORANGE, mirror: 'x' },
    { type: 'box', size: [0.7, 0.05, 5], pos: [0, 0.145, 13.2], material: 'regolith', color: ORANGE, mirror: 'z' },
    // edge lights
    { type: 'light', radius: 0.16, power_w: 30, pos: polar(17.6, 22.5, 0.2), mirror: 'xz' },
    { type: 'light', radius: 0.16, power_w: 30, pos: polar(17.6, 67.5, 0.2), mirror: 'xz' },
  ],
};

// ---------------------------------------------------------------- lamp post
designs['lamp-post'] = {
  name: 'Lamp post', kind: 'structure', parts: [
    { type: 'cylinder', radius: 0.32, height: 0.35, pos: [0, 0.175, 0], material: 'regolith' },
    { type: 'cylinder', radius: 0.07, radius_top: 0.05, height: 5.6, pos: [0, 3.15, 0], material: 'aluminum', shell: 0.004, color: WHITE },
    { type: 'box', size: [1.3, 0.07, 0.07], pos: [0.55, 5.85, 0], material: 'aluminum', color: WHITE },
    { type: 'box', size: [0.55, 0.1, 0.34], pos: [1.0, 5.76, 0], material: 'aluminum', shell: 0.003, color: DARK },
    { type: 'light', radius: 0.2, power_w: 60, pos: [1.0, 5.6, 0] },
    { type: 'cylinder', radius: 0.1, height: 0.3, pos: [0, 4.6, 0], material: 'aluminum', shell: 0.003, color: ORANGE },
    { type: 'battery', chem: 'lfp', size: [0.24, 0.4, 0.24], pos: [0, 0.75, 0], color: DARK },
    { type: 'solar_panel', size: [0.7, 0.9], tech: 'silicon', pos: [-0.2, 6.02, 0], rot: [0, 0, 20] },
  ],
};

// ---------------------------------------------------------------- excavator
designs['excavator'] = {
  name: 'Badger', kind: 'vehicle', parts: [
    { type: 'box', size: [4.4, 0.5, 1.9], pos: [-0.1, 1.2, 0], material: 'steel', shell: 0.008, color: WHITE },
    { type: 'wheel', radius: 0.72, width: 0.55, motor_w: 8000, steer: true, pos: [1.55, 0.72, 1.35], mirror: 'z' },
    { type: 'wheel', radius: 0.72, width: 0.55, motor_w: 8000, pos: [-0.05, 0.72, 1.35], mirror: 'z' },
    { type: 'wheel', radius: 0.72, width: 0.55, motor_w: 8000, pos: [-1.65, 0.72, 1.35], mirror: 'z' },
    { type: 'battery', chem: 'nmc', size: [1.5, 0.4, 1.5], pos: [0.55, 1.65, 0], color: DARK },
    // bucket and boom
    { type: 'scoop', width: 2.5, depth: 0.3, motor_w: 9000, pos: [3.35, 0.42, 0], material: 'steel', color: ORANGE },
    { type: 'box', size: [1.9, 0.2, 0.2], pos: [2.5, 1.0, 0.85], rot: [0, 0, -36], material: 'steel', shell: 0.008, color: ORANGE, mirror: 'z' },
    { type: 'cylinder', radius: 0.07, height: 1.5, pos: [2.25, 1.55, 0.6], rot: [0, 0, 66], material: 'stainless', mirror: 'z' },
    // spoil hopper and counterweight at the back
    { type: 'hopper', size: [1.9, 1.0, 1.9], pos: [-1.2, 1.97, 0], material: 'steel', shell: 0.006, color: GREY },
    { type: 'box', size: [0.4, 0.6, 1.9], pos: [-2.5, 1.25, 0], material: 'steel', shell: 0.01, color: DARK },
    // eyes
    // sensor mast folds forward onto the deck to ship (2.72 m pallet height)
    { type: 'cylinder', radius: 0.05, height: 1.3, pos: [1.1, 2.5, -0.55], material: 'aluminum', shell: 0.003, color: WHITE, stowed: { pos: [1.1, 2.0, -0.55], rot: [0, 0, -90] } },
    { type: 'box', size: [0.3, 0.2, 0.44], pos: [1.15, 3.2, -0.55], material: 'aluminum', shell: 0.003, color: DARK, stowed: { pos: [1.95, 2.0, -0.55] } },
    { type: 'light', radius: 0.09, power_w: 80, pos: [2.12, 1.25, 0.7], mirror: 'z' },
    { type: 'computer', size: [0.3, 0.3, 0.6], pos: [1.6, 1.6, 0.2] },
    { type: 'starlink', pos: [0.4, 2.2, 0.55] },
    { type: 'cylinder', radius: 0.03, height: 0.3, pos: [0.4, 2.0, 0.55], material: 'aluminum' },
  ],
};

// ---------------------------------------------------------------- hauler
designs['hauler'] = {
  name: 'Mule', kind: 'vehicle', parts: [
    { type: 'box', size: [5.2, 0.4, 1.7], pos: [0, 1.1, 0], material: 'steel', shell: 0.008, color: DARK },
    { type: 'wheel', radius: 0.68, width: 0.5, motor_w: 7000, steer: true, pos: [1.9, 0.68, 1.3], mirror: 'z' },
    { type: 'wheel', radius: 0.68, width: 0.5, motor_w: 7000, pos: [-0.3, 0.68, 1.3], mirror: 'z' },
    { type: 'wheel', radius: 0.68, width: 0.5, motor_w: 7000, pos: [-1.85, 0.68, 1.3], mirror: 'z' },
    // drive module up front
    { type: 'box', size: [1.3, 1.0, 1.9], pos: [1.95, 1.8, 0], material: 'aluminum', shell: 0.005, color: WHITE },
    { type: 'computer', size: [0.1, 0.3, 1.5], pos: [2.63, 1.95, 0] },
    { type: 'battery', chem: 'nmc', size: [0.5, 0.8, 1.6], pos: [1.0, 1.7, 0], color: DARK },
    { type: 'light', radius: 0.09, power_w: 80, pos: [2.63, 1.5, 0.7], mirror: 'z' },
    // tipping bed
    { type: 'hopper', size: [3.3, 1.3, 2.3], pos: [-1.0, 1.97, 0], material: 'aluminum', shell: 0.006, color: WHITE },
    { type: 'box', size: [3.36, 0.16, 0.08], pos: [-1.0, 2.56, 1.18], material: 'aluminum', color: ORANGE, mirror: 'z' },
    { type: 'starlink', pos: [1.9, 2.4, 0] },
  ],
};

// ---------------------------------------------------------------- scout
designs['scout'] = {
  name: 'Swift', kind: 'vehicle', parts: [
    { type: 'box', size: [1.4, 0.22, 0.7], pos: [0, 0.5, 0], material: 'aluminum', shell: 0.003, color: WHITE },
    { type: 'wheel', radius: 0.3, width: 0.16, motor_w: 500, steer: true, pos: [0.6, 0.3, 0.52], mirror: 'z' },
    { type: 'wheel', radius: 0.3, width: 0.16, motor_w: 500, pos: [-0.6, 0.3, 0.52], mirror: 'z' },
    { type: 'battery', chem: 'nmc', size: [0.6, 0.1, 0.5], pos: [-0.1, 0.66, 0], color: DARK },
    { type: 'solar_panel', size: [0.9, 0.9], tech: 'triple_junction', pos: [-0.3, 0.9, 0] },
    { type: 'cylinder', radius: 0.025, height: 0.2, pos: [-0.3, 0.8, 0], material: 'aluminum' },
    // camera mast
    { type: 'cylinder', radius: 0.02, height: 0.95, pos: [0.55, 1.08, -0.26], material: 'cfrp' },
    { type: 'box', size: [0.14, 0.12, 0.3], pos: [0.56, 1.6, -0.26], material: 'aluminum', shell: 0.002, color: ORANGE },
    { type: 'light', radius: 0.04, power_w: 20, pos: [0.72, 0.52, 0.22], mirror: 'z' },
    { type: 'computer', size: [0.2, 0.1, 0.4], pos: [0.5, 0.66, 0] },
    { type: 'starlink', size: [0.4, 0.26], pos: [0.2, 1.02, 0] },
  ],
};

// ---------------------------------------------------------------- aircraft
// Thin air needs disc area, not power: four wide, many-bladed rotors turning
// at the tip-speed limit, and everything else as light as carbon allows.
function quad({ name, R, blades, chord, motor_w, arm, hubY, body, battery, panel, link, cpu }) {
  const [br, bl, by] = body;           // fuselage radius, length, axis height
  const d = arm * Math.SQRT2;
  const skidZ = n(br + 0.14), strutH = n(by - br * 0.6);
  return {
    name, kind: 'vehicle', parts: [
      { type: 'rotor', radius: R, blades, chord, motor_w, pos: [arm, n(hubY + 0.2 * R * 0.1 + 0.12 * br), arm], mirror: 'xz' },
      { type: 'cylinder', radius: n(br * 0.13), ...strut(45, br * 0.8, n(by + br * 0.3), d, hubY - br * 0.3), material: 'cfrp', shell: 0.0008, mirror: 'xz' },
      { type: 'cylinder', radius: n(br * 0.24), height: n(br * 0.9), pos: [arm, n(hubY - br * 0.3), arm], material: 'cfrp', shell: 0.001, color: ORANGE, mirror: 'xz' },
      // fuselage, tail boom and fin
      { type: 'capsule', radius: br, height: bl, pos: [0, by, 0], rot: [0, 0, 90], material: 'cfrp', shell: 0.0008, color: WHITE },
      { type: 'cylinder', radius: n(br * 1.03), height: n(br * 0.5), pos: [n(bl * 0.22), by, 0], rot: [0, 0, 90], material: 'cfrp', shell: 0.0008, color: ORANGE },
      { type: 'cylinder', radius: n(br * 0.16), height: n(bl * 0.7), pos: [n(-bl * 0.78), n(by + br * 0.3), 0], rot: [0, 0, 90], material: 'cfrp', shell: 0.0008, color: WHITE },
      { type: 'box', size: [n(br * 1.3), n(br * 1.7), 0.02], pos: [n(-bl * 1.08), n(by + br * 1.0), 0], rot: [0, 0, 20], material: 'cfrp', shell: 0.0008, color: ORANGE },
      // eye, brain, link
      { type: 'sphere', radius: n(br * 0.32), pos: [n(bl * 0.33), n(by - br * 0.95), 0], material: 'aluminum', shell: 0.002, color: DARK },
      { type: 'computer', size: cpu, pos: [n(bl / 2 - cpu[0] / 2 - 0.01), by, 0] },
      { type: 'starlink', size: link, pos: [n(bl * 0.2), n(by + br + 0.05), 0] },
      { type: 'solar_panel', size: panel, tech: 'triple_junction', pos: [n(-bl * 0.16), n(by + br + 0.03), 0] },
      { type: 'battery', chem: 'nmc', size: battery, pos: [0, n(by - br - battery[1] / 2 + 0.02), 0], color: DARK },
      // skids
      { type: 'cylinder', radius: n(br * 0.07), height: n(bl * 0.75), pos: [0, n(br * 0.07), skidZ], rot: [0, 0, 90], material: 'cfrp', shell: 0.001, mirror: 'z' },
      { type: 'cylinder', radius: n(br * 0.05), height: n(Math.hypot(strutH, 0.12)), pos: [n(bl * 0.22), n(strutH / 2 + br * 0.07), n(skidZ - 0.06)], rot: [n(-Math.atan2(0.12, strutH) / D2R), 0, 0], material: 'cfrp', shell: 0.001, mirror: 'xz' },
    ],
  };
}

designs['aircraft'] = quad({
  name: 'Kestrel', R: 1.6, blades: 7, chord: 0.12, motor_w: 3200, arm: 1.9, hubY: 1.5,
  body: [0.38, 2.6, 0.9], battery: [0.62, 0.1, 0.15], panel: [1.1, 0.5], link: [0.36, 0.24], cpu: [0.06, 0.12, 0.3],
});

// ---------------------------------------------------------------- pathfinder rover (the sample)
designs['pathfinder-rover'] = {
  name: 'Mole 1', kind: 'vehicle', parts: [
    { type: 'box', size: [2.6, 0.18, 1.3], pos: [0, 0.75, 0], material: 'aluminum', shell: 0.005, color: WHITE },
    { type: 'battery', chem: 'nmc', size: [1.2, 0.16, 0.9], pos: [0.5, 0.93, 0], color: DARK },
    { type: 'wheel', radius: 0.42, width: 0.32, motor_w: 1500, steer: true, pos: [1.0, 0.42, 0.85], mirror: 'z' },
    { type: 'wheel', radius: 0.42, width: 0.32, motor_w: 1500, pos: [0, 0.42, 0.85], mirror: 'z' },
    { type: 'wheel', radius: 0.42, width: 0.32, motor_w: 1500, pos: [-1.0, 0.42, 0.85], mirror: 'z' },
    { type: 'hopper', size: [1.1, 0.5, 1.1], pos: [-0.7, 1.1, 0], material: 'aluminum', shell: 0.004, color: WHITE },
    { type: 'scoop', width: 1.2, depth: 0.12, motor_w: 800, pos: [1.75, 0.35, 0], material: 'steel' },
    { type: 'box', size: [0.55, 0.07, 0.07], pos: [1.45, 0.58, 0.45], rot: [0, 0, -25], material: 'steel', color: ORANGE, mirror: 'z' },
    { type: 'solar_panel', size: [1.3, 1.2], pos: [0.55, 1.32, 0], tech: 'triple_junction' },
    { type: 'cylinder', radius: 0.03, height: 0.32, pos: [0.55, 1.16, 0], material: 'aluminum' },
    { type: 'cylinder', radius: 0.02, height: 0.75, pos: [1.15, 1.2, -0.5], material: 'cfrp' },
    { type: 'box', size: [0.2, 0.14, 0.3], pos: [1.16, 1.63, -0.5], material: 'aluminum', shell: 0.003, color: ORANGE },
    { type: 'light', radius: 0.06, power_w: 40, pos: [1.32, 0.9, 0.5], mirror: 'z' },
    { type: 'computer', size: [0.16, 0.14, 0.5], pos: [1.2, 0.91, 0.1] },
    { type: 'starlink', pos: [-0.55, 1.62, -0.42] },
    { type: 'cylinder', radius: 0.02, height: 0.75, pos: [-0.55, 1.2, -0.42], material: 'cfrp' },
  ],
};

// ---------------------------------------------------------------- starters
designs['starter-buggy'] = {
  name: 'Pup', kind: 'vehicle', parts: [
    { type: 'box', size: [1.5, 0.2, 0.8], pos: [0, 0.55, 0], material: 'aluminum', shell: 0.004, color: WHITE },
    { type: 'wheel', radius: 0.34, width: 0.22, motor_w: 600, steer: true, pos: [0.6, 0.34, 0.62], mirror: 'z' },
    { type: 'wheel', radius: 0.34, width: 0.22, motor_w: 600, pos: [-0.6, 0.34, 0.62], mirror: 'z' },
    { type: 'battery', chem: 'lfp', size: [0.7, 0.14, 0.6], pos: [-0.15, 0.72, 0], color: DARK },
    { type: 'computer', size: [0.3, 0.26, 0.56], pos: [0.5, 0.78, 0], color: ORANGE },
    { type: 'starlink', size: [0.45, 0.3], pos: [-0.25, 1.0, 0] },
    { type: 'cylinder', radius: 0.02, height: 0.2, pos: [-0.25, 0.89, 0], material: 'aluminum' },
    { type: 'light', radius: 0.05, power_w: 20, pos: [0.76, 0.6, 0.25], mirror: 'z' },
  ],
};

designs['starter-digger'] = {
  name: 'Sprout', kind: 'vehicle', parts: [
    { type: 'box', size: [1.8, 0.25, 0.95], pos: [0, 0.68, 0], material: 'steel', shell: 0.003, color: WHITE },
    { type: 'wheel', radius: 0.4, width: 0.3, motor_w: 1200, steer: true, pos: [0.65, 0.4, 0.72], mirror: 'z' },
    { type: 'wheel', radius: 0.4, width: 0.3, motor_w: 1200, pos: [-0.65, 0.4, 0.72], mirror: 'z' },
    { type: 'battery', chem: 'lfp', size: [0.6, 0.18, 0.7], pos: [0.45, 0.9, 0], color: DARK },
    { type: 'hopper', size: [0.85, 0.5, 0.9], pos: [-0.45, 1.06, 0], material: 'aluminum', shell: 0.004, color: WHITE },
    { type: 'scoop', width: 0.8, depth: 0.08, motor_w: 500, pos: [1.38, 0.3, 0], material: 'steel', color: ORANGE },
    { type: 'box', size: [0.5, 0.06, 0.06], pos: [1.1, 0.5, 0.32], rot: [0, 0, -28], material: 'steel', color: ORANGE, mirror: 'z' },
    { type: 'light', radius: 0.05, power_w: 20, pos: [0.92, 0.72, 0.36], mirror: 'z' },
    { type: 'computer', size: [0.14, 0.16, 0.5], pos: [0.82, 0.89, 0] },
    { type: 'starlink', size: [0.45, 0.3], pos: [0.4, 1.12, 0] },
    { type: 'cylinder', radius: 0.02, height: 0.14, pos: [0.4, 1.05, 0], material: 'aluminum' },
  ],
};

designs['starter-truck'] = {
  name: 'Barrow', kind: 'vehicle', parts: [
    { type: 'box', size: [2.2, 0.2, 0.9], pos: [0, 0.62, 0], material: 'aluminum', shell: 0.004, color: DARK },
    { type: 'wheel', radius: 0.36, width: 0.26, motor_w: 800, steer: true, pos: [0.8, 0.36, 0.7], mirror: 'z' },
    { type: 'wheel', radius: 0.36, width: 0.26, motor_w: 800, pos: [0, 0.36, 0.7], mirror: 'z' },
    { type: 'wheel', radius: 0.36, width: 0.26, motor_w: 800, pos: [-0.8, 0.36, 0.7], mirror: 'z' },
    { type: 'battery', chem: 'lfp', size: [0.35, 0.4, 0.8], pos: [0.85, 0.92, 0], color: DARK },
    { type: 'computer', size: [0.1, 0.36, 0.76], pos: [1.07, 0.9, 0], color: ORANGE },
    { type: 'starlink', size: [0.45, 0.3], pos: [0.85, 1.2, 0] },
    { type: 'cylinder', radius: 0.02, height: 0.1, pos: [0.85, 1.15, 0], material: 'aluminum' },
    { type: 'hopper', size: [1.5, 0.6, 1.1], pos: [-0.3, 1.03, 0], material: 'aluminum', shell: 0.004, color: WHITE },
    { type: 'light', radius: 0.05, power_w: 20, pos: [1.08, 0.8, 0.3], mirror: 'z' },
  ],
};

designs['starter-flyer'] = quad({
  name: 'Gnat', R: 1.0, blades: 6, chord: 0.08, motor_w: 1100, arm: 1.2, hubY: 0.85,
  body: [0.18, 1.2, 0.5], battery: [0.3, 0.06, 0.15], panel: [0.5, 0.24], link: [0.24, 0.16], cpu: [0.04, 0.06, 0.14],
});

// ---------------------------------------------------------------- write
function stringify(d) {
  const parts = d.parts.map((p) => '    ' + JSON.stringify(p).replace(/":/g, '": ').replace(/,"/g, ', "').replace(/^\{/, '{ ').replace(/\}$/, ' }').replace(/\[([^\[\]]*)\]/g, (m, a) => '[' + a.split(',').join(', ') + ']'));
  return `{\n  "format": "adf/0",\n  "name": ${JSON.stringify(d.name)},\n  "kind": ${JSON.stringify(d.kind)},\n  "parts": [\n${parts.join(',\n')}\n  ]\n}\n`;
}
// The data centre and the lamp post are now gen-v2.mjs's (sized to their heat and their night): never written from here.
delete designs['data-centre'];
delete designs['lamp-post'];
for (const [slug, d] of Object.entries(designs)) {
  if (only.length && !only.includes(slug)) continue;
  const text = stringify(d);
  JSON.parse(text);
  fs.writeFileSync(path.join(dir, slug + '.json'), text);
}
console.log('wrote', (only.length ? only : Object.keys(designs)).length, 'designs');
