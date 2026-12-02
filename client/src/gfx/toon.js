// Shared look. Every lit surface in the game uses toon() so the whole world
// reads as one painted style: flat bands of light, soft colour, no gloss.
import * as THREE from 'three';

export const PALETTE = {
  ink: '#1c1a17',
  paper: '#f4efe6',
  accent: '#ff7a45',
  marsDust: '#c9734a',
  marsRock: '#8f4a32',
  marsShadow: '#5b2f2a',
  marsSkyDay: '#e3b98f',
  marsSkyHorizon: '#f0d2ab',
  marsSunset: '#6f93b8',
  ice: '#dfeef2',
  earthSea: '#2f6d8f',
  earthSand: '#e2cfa3',
  earthGrass: '#7c9a5b',
  steel: '#c9ccd1',
  night: '#141a2b',
};

const ramps = new Map();
/** A stepped light ramp. steps = number of flat bands. */
export function gradientMap(steps = 4) {
  if (ramps.has(steps)) return ramps.get(steps);
  const data = new Uint8Array(steps * 4);
  for (let i = 0; i < steps; i++) {
    const v = Math.round(255 * (0.35 + 0.65 * (i / (steps - 1)) ** 0.85));
    data.set([v, v, v, 255], i * 4);
  }
  const tex = new THREE.DataTexture(data, steps, 1, THREE.RGBAFormat);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  ramps.set(steps, tex);
  return tex;
}

/** The standard material. */
export function toon(color, opts = {}) {
  const { steps = 4, ...rest } = opts;
  return new THREE.MeshToonMaterial({ color, gradientMap: gradientMap(steps), ...rest });
}

/** Unlit glowing surface (lamps, screens, markers). */
export function glow(color, opts = {}) {
  return new THREE.MeshBasicMaterial({ color, toneMapped: false, ...opts });
}

/** Thin dark edge lines that give boxes a drawn look. */
export function edges(geometry, color = PALETTE.ink, opacity = 0.35, angle = 28) {
  const lines = new THREE.LineSegments(
    new THREE.EdgesGeometry(geometry, angle),
    new THREE.LineBasicMaterial({ color, transparent: true, opacity }),
  );
  lines.raycast = () => {};
  return lines;
}

/** One sun plus a sky/ground fill. Scenes set direction and colours. */
export function sunRig({ sun = '#fff1dc', sky = '#cfd9e6', ground = '#8a6a55', intensity = 2.4, fill = 1.1 } = {}) {
  const group = new THREE.Group();
  const dir = new THREE.DirectionalLight(sun, intensity);
  dir.position.set(0.5, 0.8, 0.3);
  const hemi = new THREE.HemisphereLight(sky, ground, fill);
  group.add(dir, dir.target, hemi);
  return { group, dir, hemi, setDirection(v) { dir.position.copy(v).multiplyScalar(100); } };
}
