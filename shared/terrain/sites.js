// What is particular to each site, and the shapes its landmarks are cut to.
// Every number here is part of the ground: change one and the terrain's
// version changes with it (version.js hashes this file's exports).

// The shapes a butte can take. tiers: cliffs from the top down, each
// [radius of its top edge, radius of its foot, share of the height], radii as
// shares of the butte's own. tal: share of the height in the talus, tpow: how
// hollow the talus is. lean: the upper tiers stand off centre. tilt: the top
// dips to one side by this share. fall: [half width (rad), retreat] of a side
// that has come down as rubble. gul: [count, depth] of gullies cut back into
// the edge. lobe: two-lobed outline. knob: roughness of the summit.
export const STYLES = {
  stack: { tiers: [[0.58, 0.70, 0.36], [0.77, 0.88, 0.27]], tal: 0.37, tpow: 1.35 },
  mesa: { tiers: [[0.80, 0.89, 0.62]], tal: 0.38, tpow: 1.5, knob: 0.04, gul: [4, 0.08] },
  spire: { tiers: [[0.13, 0.22, 0.36], [0.33, 0.45, 0.24]], tal: 0.40, tpow: 2.0, lean: 0.05 },
  cuesta: { tiers: [[0.60, 0.72, 0.52]], tal: 0.48, tpow: 1.3, tilt: 0.62, lean: 0.07 },
  castle: { tiers: [[0.38, 0.45, 0.24], [0.60, 0.67, 0.24], [0.81, 0.88, 0.20]], tal: 0.32, tpow: 1.4, knob: 0.14 },
  ruin: { tiers: [[0.74, 0.84, 0.58]], tal: 0.42, tpow: 1.4, fall: [1.15, 0.26], gul: [3, 0.16], knob: 0.06 },
  knob: { tiers: [[0.40, 0.78, 0.55]], tal: 0.45, tpow: 1.15 },
  twin: { tiers: [[0.50, 0.62, 0.40], [0.76, 0.87, 0.24]], tal: 0.36, tpow: 1.4, lobe: 0.30, gul: [2, 0.12] },
};
export const WILD_STYLES = ['stack', 'mesa', 'spire', 'cuesta', 'castle', 'ruin', 'knob', 'twin', 'mesa', 'ruin'];

// Hand-placed landmarks and the ground kept clear for the round-2 bases.
// wind: the way sand moves (unit, x east, z south). flats: centre and half
// sizes, m = soft margin. buttes: r = radius of the cap, h = height, el =
// stretch along rot (rad), style = one of STYLES, dir = the way it leans,
// dips or has fallen (rad, optional). scarp: mean height of the ice cliff.
export const SITE_CFG = {
  jezero: {
    wind: [0.866, 0.5], column: 2021, phase: 31, tone: [0.4, 0.7],
    flats: [{ x: -650, z: -1280, hx: 450, hz: 300, m: 170 }],
    buttes: [
      { name: 'south butte', x: -420, z: -790, r: 82, h: 52, el: 1.5, rot: 0.6, style: 'cuesta', dir: 2.4 },
      { name: 'west butte', x: -1215, z: -905, r: 105, h: 74, el: 1.7, rot: 0.9, style: 'ruin', dir: 0.7 },
      { name: 'scarp outlier', x: -1235, z: -1445, r: 62, h: 44, el: 1.2, rot: 0.2, style: 'spire' },
      { name: 'nose butte', x: -330, z: -1800, r: 56, h: 46, el: 1.3, rot: 2.1, style: 'castle' },
      { name: 'nose stack', x: -505, z: -1885, r: 30, h: 34, el: 1.0, rot: 0, style: 'spire' },
      { name: 'east knob', x: 640, z: -540, r: 58, h: 27, el: 1.4, rot: 1.2, style: 'knob' },
      { name: 'south-west mesa', x: -780, z: 590, r: 76, h: 31, el: 1.9, rot: 2.6, style: 'mesa' },
    ],
  },
  korolev: {
    wind: [0.49, 0.87], column: 7331, phase: 12, scarp: 50, tone: [0.4, 0.65],
    flats: [{ x: 1610, z: -650, hx: 270, hz: 400, m: 160 }],
    buttes: [
      // Moved west in round 3: the base plan's industry district took its old ground at (1130, -260).
      { name: 'gate rock', x: 720, z: -180, r: 74, h: 58, el: 1.5, rot: 1.5708, style: 'castle' },
      { name: 'east stack', x: 2140, z: -690, r: 62, h: 64, el: 1.2, rot: 0.4, style: 'spire' },
      { name: 'south table', x: 1520, z: 180, r: 125, h: 72, el: 1.8, rot: 0.9, style: 'ruin', dir: 4.4 },
      { name: 'base knob', x: 560, z: 420, r: 55, h: 30, el: 1.3, rot: 1.9, style: 'cuesta', dir: 1.0 },
      { name: 'west table', x: -900, z: 1180, r: 95, h: 46, el: 1.6, rot: 2.9, style: 'mesa' },
    ],
  },
};

/** The settings of a site with no entry above: a plain with the common relief on it. */
export const PLAIN_CFG = { wind: [0.866, 0.5], column: 1, phase: 0, flats: [], buttes: [] };
