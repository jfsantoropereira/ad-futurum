// The hall's light: the game's shared model (gfx/light.js) with preset `ac`,
// moved indoors. The key is the bank of roof lamps over the build stand, not
// the Mars sun; the shade is a cool indigo; the air thickens toward the far
// walls so the design on the stand is the clearest thing in the room.
import * as THREE from 'three';
import { LOOKS } from '../../gfx/looks.js';

const AC = LOOKS.ac;

export const HALL_LOOK = {
  ...AC,
  id: 'hall', name: 'factory hall',
  // a steady white-warm lamp, a little softer than the sun at Jezero
  sun: { low: '#ffe7cc', high: '#fff1df', amount: 1.02, lowAt: 5, highAt: 35 },
  // more fill than outdoors: walls and roof bounce the lamps all round
  shade: { tint: '#8a90c6', mix: 0.5, amount: 0.56, inSun: 0.3 },
  bounce: { tint: '#ffc7a3', amount: 0.28, sky: 0.46 },
  veil: { color: '#4a4772', amount: 0.08, floor: 0.5 },
  shadow: { ...AC.shadow, radius: 2.25, lo: 0.14, hi: 0.86 },
  contact: { ...AC.contact, tint: '#4a4258', reach: 1.8, ground: 0.66, objects: 0.3, tight: 0.35, broad: 1.6 },
  // indoors: the far wall is ~200 m away and should sink into the air
  haze: { distance: 230, power: 1.25, max: 0.72, lift: 0, night: 0 },
  ink: { ...AC.ink, near: 60, far: 170 },
};

// The lamp bank hangs high over the stand, ahead and to the right of the
// opening view, so the shadow falls back and left, onto the stand.
export const KEY_DIR = new THREE.Vector3(0.42, 1, 0.5).normalize();
const KEY_ELEVATION = THREE.MathUtils.radToDeg(Math.asin(KEY_DIR.y));

// colours the rig reads as "sky" (fill from above) and "ground" (bounce)
export const HALL_ENV = {
  sunDir: KEY_DIR, elevation: KEY_ELEVATION, day: 1,
  zenith: new THREE.Color('#9aa3c4'), horizon: new THREE.Color('#7a8098'), ground: new THREE.Color('#77695c'),
};

// the air between you and the far wall: cool away from the lamps, warmer toward them
export const HAZE = { away: '#343a4d', toward: '#4a4859' };
export const BACKGROUND = '#383d4f';
