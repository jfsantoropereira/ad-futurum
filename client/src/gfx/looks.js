// The looks: one preset object each for the lighting model in light.js.
// Mars draws MARS_AC unless the route says ?look=a|b|c (or ?look=old for the
// lighting from before the rig). Starbase and the factory hall build on `ac`.
//
// Fields (all colours are display colours, amounts are plain multipliers):
//   bands    object light steps: N.L edges, the level of each band, edge softness
//   ground   terrain steps, measured against the light a flat patch gets:
//            dim/bright = offsets where a slope turns darker/brighter, term = N.L
//            below which it is in its own shade, levels = [dim, flat, bright]
//   sun      colour at low and high sun, amount
//   shade    the fill from above: the sky's colour pulled toward tint by mix;
//            inSun = share of it that also lands on sunlit faces
//   bounce   the fill from below: sunlit ground colour times tint; sky = share of the sky fill
//   veil     this colour added over everything not in sun, in proportion to how
//            pale the surface is (floor = share that even black gets).
//            dark (optional): form for surfaces too dark to show the fill, as
//            two steps of the veil. core/back = its strength in the core shadow
//            and on the side turned away from the sun, edge/soft = where the
//            step falls, lean = how far that side tilts up to the sky, sun =
//            share of the sunlight a dark surface shows whatever its colour,
//            night = share of the night key light it shows after dark (so a black
//            hull is still a hull at night)
//   night    fill and key light once the sun is down
//   shadow   sun shadow edge: kernel radius in texels, lo/hi = how hard the edge is cut
//   hills    heightfield shadows: edge softness (0 crisp .. 1), strength
//   contact  shade under objects: tint it multiplies toward, strength on the
//            ground and on objects' feet (feet = height in m it climbs), reach =
//            how high an underside still counts, tight/broad = blur radii in m
//   haze     distance (m) at which it has mostly closed in, power (1 = plain
//            exponential, 2 = clear near and sudden far), max, lift = how much
//            of the sky's height gradient the haze follows (1 = all)
//   sky      changes to the scene's sky: saturation, steps (flat bands in the
//            gradient, 0 = smooth), tints mixed into zenith and horizon, glow
//   grade    gain, contrast about pivot, saturation, tints for darks and lights
//   ink      outline width in px (0 = none) capped at maxMetres, ink colour,
//            strength of the drawn edge lines (dark and pale), their fade range in m
export const LOOKS = {
  // Between gouache and clear air (the owner's pick, 2026-11-26): C's contrast
  // and sharp distance, A's cool indigo shade and a thinner ink line.
  ac: {
    id: 'ac', name: 'gouache air',
    bands: { edges: [0.06, 0.5], levels: [0, 0.86, 1], soft: 0.016 },
    ground: { dim: -0.16, bright: 0.095, term: 0.025, soft: 0.016, levels: [0.25, 0.87, 1.0] },
    sun: { low: '#ffca97', high: '#fff2e1', amount: 1.21, lowAt: 5, highAt: 35 },
    shade: { tint: '#757dd7', mix: 0.72, amount: 0.44, inSun: 0.36 },
    bounce: { tint: '#ffa97e', amount: 0.16, sky: 0.48 },
    veil: { color: '#524a9b', amount: 0.19, floor: 0.6 },
    night: { fill: '#39457d', fillAmount: 0.5, key: '#a7b6e7', amount: 0.43 },
    shadow: { radius: 0.85, lo: 0.42, hi: 0.58, strength: 1 },
    hills: { soft: 0.13, strength: 1 },
    contact: { tint: '#4b3c6a', ground: 0.71, objects: 0.32, feet: 0.75, reach: 2.3, cover: 1, tight: 0.65, broad: 2.8, tightAmount: 1.5, broadAmount: 1.8 },
    haze: { distance: 48000, power: 1.35, max: 0.77, lift: 1, night: 0.15 },
    sky: { saturation: 1.02, steps: 0, zenith: ['#ad7955', 0.38], horizon: ['#f0cda5', 0.25], glow: 0.9 },
    grade: { gain: 1.025, contrast: 1.09, saturation: 1.0, pivot: 0.5, lo: '#faf8ff', hi: '#fffaf0' },
    ink: { width: 1.0, maxMetres: 0.26, color: '#241c2a', lines: 1.35, pale: 1, near: 72, far: 190 },
  },
  // Gouache: graphic, two flat tones, violet shade on apricot light, ink lines.
  a: {
    id: 'a', name: 'gouache',
    bands: { edges: [0.1], levels: [0, 1], soft: 0.012 },
    ground: { dim: -0.2, bright: 0.09, term: 0.03, soft: 0.012, levels: [0.0, 0.86, 1.0] },
    sun: { low: '#ffc48c', high: '#fff0dc', amount: 1.2, lowAt: 6, highAt: 40 },
    shade: { tint: '#6a66e6', mix: 0.85, amount: 0.62, inSun: 0.12 },
    bounce: { tint: '#ffb48c', amount: 0.2, sky: 0.55 },
    veil: { color: '#5a4fd0', amount: 0.3, floor: 0.22 },
    night: { fill: '#3d4a8c', fillAmount: 0.5, key: '#9fb0e6', amount: 0.42 },
    shadow: { radius: 0.9, lo: 0.42, hi: 0.58, strength: 1 },
    hills: { soft: 0.15, strength: 1 },
    contact: { tint: '#5a4fb0', ground: 0.72, objects: 0.3, feet: 0.8, reach: 2.4, cover: 1, tight: 0.7, broad: 3, tightAmount: 1.5, broadAmount: 2 },
    haze: { distance: 26000, power: 1.3, max: 0.94, lift: 1, night: 0.3 },
    sky: { saturation: 1.05, steps: 5, zenith: ['#cf9566', 0.3], horizon: ['#f7d6ac', 0.3], glow: 1 },
    grade: { gain: 1.05, contrast: 1.04, saturation: 1.0, pivot: 0.5, lo: '#f6f2ff', hi: '#fff4e2' },
    ink: { width: 1.5, maxMetres: 0.32, color: '#2b1d3d', lines: 1.7, pale: 1, near: 90, far: 260 },
  },
  // Dust light: soft steps, low warm sun, the distance sinks into butterscotch haze.
  b: {
    id: 'b', name: 'dust light',
    bands: { edges: [0.0, 0.3, 0.62], levels: [0, 0.45, 0.8, 1], soft: 0.07 },
    ground: { dim: -0.1, bright: 0.12, term: 0.0, soft: 0.06, levels: [0.55, 0.86, 1.0] },
    sun: { low: '#ffa868', high: '#ffe9cf', amount: 0.98, lowAt: 8, highAt: 45 },
    shade: { tint: '#8a7fb4', mix: 0.65, amount: 0.6, inSun: 0.5 },
    bounce: { tint: '#ffc49a', amount: 0.3, sky: 0.6 },
    veil: { color: '#9a86b0', amount: 0.13, floor: 0.4 },
    night: { fill: '#46507f', fillAmount: 0.55, key: '#a9b4dd', amount: 0.36 },
    shadow: { radius: 2.6, lo: 0.04, hi: 0.96, strength: 0.92 },
    hills: { soft: 0.7, strength: 0.92 },
    contact: { tint: '#7c6c8c', ground: 0.5, objects: 0.25, feet: 1.2, reach: 3, cover: 1, tight: 1.2, broad: 4.5, tightAmount: 1.2, broadAmount: 1.8 },
    haze: { distance: 5200, power: 1.05, max: 1, lift: 0.55, night: 1.5 },
    sky: { saturation: 0.92, steps: 0, zenith: ['#d9a878', 0.45], horizon: ['#f3cf9f', 0.5], glow: 1.5 },
    grade: { gain: 1.04, contrast: 0.95, saturation: 0.88, pivot: 0.5, lo: '#fff3ea', hi: '#fff2e0' },
    ink: { width: 0, maxMetres: 0.2, color: '#4a3a3a', lines: 0.5, pale: 0.7, near: 40, far: 90 },
  },
  // Clear air: hard contrast, deep umber shade, thin cool fill, sharp distance.
  c: {
    id: 'c', name: 'clear air',
    bands: { edges: [0.04, 0.5], levels: [0, 0.82, 1], soft: 0.02 },
    ground: { dim: -0.12, bright: 0.1, term: 0.02, soft: 0.02, levels: [0.5, 0.88, 1.0] },
    sun: { low: '#ffd0a2', high: '#fff4e6', amount: 1.22, lowAt: 4, highAt: 30 },
    shade: { tint: '#7f93c8', mix: 0.6, amount: 0.26, inSun: 0.6 },
    bounce: { tint: '#ff9e70', amount: 0.12, sky: 0.4 },
    veil: { color: '#4a4466', amount: 0.085, floor: 1 },
    night: { fill: '#34406e', fillAmount: 0.5, key: '#aebce8', amount: 0.44 },
    shadow: { radius: 0.8, lo: 0.42, hi: 0.58, strength: 1 },
    hills: { soft: 0.12, strength: 1 },
    contact: { tint: '#3c2824', ground: 0.7, objects: 0.35, feet: 0.7, reach: 2.2, cover: 1, tight: 0.6, broad: 2.6, tightAmount: 1.5, broadAmount: 1.6 },
    haze: { distance: 90000, power: 1.4, max: 0.6, lift: 1, night: 0 },
    sky: { saturation: 1.0, steps: 0, zenith: ['#8a5c44', 0.45], horizon: ['#e9c49e', 0.2], glow: 0.8 },
    grade: { gain: 1.0, contrast: 1.14, saturation: 1.0, pivot: 0.5, lo: '#ffffff', hi: '#ffffff' },
    ink: { width: 0, maxMetres: 0.2, color: '#1c1a17', lines: 1, pale: 1, near: 55, far: 120 },
  },
};

// Mars: `ac` plus form on dark surfaces in shade, so the heat-shield side of a
// parked ship is a round hull and not a flat slab. Kept apart from `ac`, which
// Starbase and the factory hall spread into their own presets.
export const MARS_AC = { ...LOOKS.ac, veil: { ...LOOKS.ac.veil, dark: { edge: 0.3, soft: 0.03, core: 0.7, back: 1.7, lean: 0.35, sun: 0.025, night: 0.09 } } };
