import * as THREE from 'three';
import { starlinkModel, starmindModel } from './satelliteModels.js';

const TAU = 2 * Math.PI;
const GOLDEN_TURN = .61803398875;
const PHASE_TURN = Math.SQRT2 - 1;
const NORTH = new THREE.Vector3(0, 1, 0);
const ORBIT_SPEED = 4;
const FADE_SECONDS = 1;
const SHELLS = {
  earth: { mu: 3.986004418e14, starlink: 550_000, starmind: 1_200_000 },
  mars: { mu: 4.282837e13, starlink: 450_000, starmind: 950_000 },
};

const vertexShader = /* glsl */`
  attribute vec3 orbit;
  attribute float presence;
  attribute vec3 color;
  attribute float tracksSun;
  uniform vec3 sunlight;
  uniform vec2 viewport;
  uniform float radius, angle, size;
  varying vec3 litColor;
  varying float opacity, illumination;

  void main() {
    float phase = orbit.z + angle;
    float c = cos(phase), s = sin(phase);
    float nodeX = cos(orbit.x), nodeZ = sin(orbit.x);
    vec3 u = vec3(nodeX, 0., nodeZ);
    vec3 v = vec3(nodeZ * cos(orbit.y), sin(orbit.y), -nodeX * cos(orbit.y));
    vec3 zenith = u * c + v * s;
    vec3 point = radius * zenith;
    vec4 center = modelViewMatrix * vec4(point, 1.);
    mat3 toView = mat3(modelViewMatrix) / length(modelViewMatrix[0].xyz);

    // The ground-facing antenna deck stays down while the wings track the Sun.
    // At alignment the orbit tangent gives the span axis a stable direction.
    vec3 hinge = cross(sunlight, zenith);
    vec3 span = dot(hinge, hinge) > .0001 ? normalize(hinge) : v * c - u * s;
    vec3 deck = cross(zenith, span);
    vec3 solar = normalize(cross(sunlight, span));
    vec3 solarNormal = cross(span, solar);

    // Keep some panel area visible when the view is nearly edge-on.
    vec3 eye = normalize(-center.xyz);
    float face = abs(dot(toView * solarNormal, eye));
    float cant = .5 * (1. - smoothstep(.1, .52, face)) * dot(toView * solar, eye);
    solar = normalize(solar - solarNormal * cant);
    mat3 attitude = mat3(span, mix(deck, solar, tracksSun), mix(zenith, cross(span, solar), tracksSun));

    // Enlarge only the spacecraft, keeping the orbit at its usual depth.
    float pixelScale = 2. * size * -center.z / (viewport.y * projectionMatrix[1][1]);
    vec3 offset = toView * (attitude * position) * pixelScale;
    gl_Position = projectionMatrix * (center + vec4(offset, 0.));
    opacity = presence;

    float facingSun = dot(attitude * normal, sunlight);
    litColor = color * (.47 + .22 * step(.08, facingSun) + .31 * step(.55, facingSun));
    // Cylindrical eclipse shadow, in planet radii.
    float facing = dot(point, sunlight);
    illumination = facing < 0. ? smoothstep(.985, 1.015, length(point - sunlight * facing)) : 1.;
  }
`;

const fragmentShader = /* glsl */`
  uniform float visibility, eclipseFloor;
  varying vec3 litColor;
  varying float opacity, illumination;

  void main() {
    float alpha = opacity * visibility;
    if (alpha <= .001) discard;
    gl_FragColor = vec4(litColor * mix(eclipseFloor, 1., illumination), alpha);
    #include <colorspace_fragment>
  }
`;

function makeShell({ base = 0, limit, altitude, mu, planetRadius, starmind = false, uniforms }) {
  const orbitRadius = planetRadius + altitude;
  const angularSpeed = Math.sqrt(mu / orbitRadius ** 3) * ORBIT_SPEED;
  const geometry = starmind ? starmindModel() : starlinkModel();

  const orbits = new Float32Array(limit * 3);
  const inclinations = starmind ? [43, 63, 78] : [53, 70, 84];
  for (let i = 0; i < limit; i++) {
    const fixed = i < base;
    const slot = fixed ? i : i - base;
    const planes = fixed ? 6 : starmind ? 16 : 36;
    const plane = slot % planes;
    const row = Math.floor(slot / planes);
    const node = plane + (fixed ? 0 : 6);
    const phase = fixed ? row / (base / planes) : row * GOLDEN_TURN + .21;
    orbits[i * 3] = ((node * GOLDEN_TURN) % 1) * TAU + (starmind ? .91 : 0);
    orbits[i * 3 + 1] = THREE.MathUtils.degToRad(inclinations[plane % inclinations.length]);
    orbits[i * 3 + 2] = ((phase + plane * PHASE_TURN) % 1) * TAU;
  }
  geometry.setAttribute('orbit', new THREE.InstancedBufferAttribute(orbits, 3));
  const opacity = new THREE.InstancedBufferAttribute(new Float32Array(limit).fill(1, 0, base), 1)
    .setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('presence', opacity);
  geometry.instanceCount = base;

  const angle = { value: 0 };
  const material = new THREE.ShaderMaterial({
    uniforms: {
      ...uniforms, angle, radius: { value: orbitRadius / planetRadius },
      size: { value: starmind ? 9 : 6.25 },
      eclipseFloor: { value: starmind ? .16 : .09 },
    },
    vertexShader, fragmentShader, transparent: true, toneMapped: false,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = starmind ? 'Starmind' : 'Starlink';
  mesh.frustumCulled = false;
  mesh.renderOrder = starmind ? 2 : 1;

  let target = base;
  let fading = false;
  return {
    mesh,
    update(extra, seconds, dt) {
      angle.value = (seconds * angularSpeed) % TAU;
      const wanted = base + (Number.isFinite(extra) ? Math.min(Math.max(0, Math.floor(extra)), limit - base) : 0);
      if (!fading && wanted === target) return;
      target = wanted;
      fading = false;
      const end = Math.max(target, geometry.instanceCount);
      const step = dt / FADE_SECONDS;
      let count = target;
      for (let i = base; i < end; i++) {
        const appearing = i < target;
        const alpha = opacity.array[i];
        const next = appearing ? Math.min(1, alpha + step) : Math.max(0, alpha - step);
        opacity.array[i] = next;
        if (next > 0) count = Math.max(count, i + 1);
        if (next !== (appearing ? 1 : 0)) fading = true;
      }
      geometry.instanceCount = count;
      opacity.clearUpdateRanges();
      opacity.addUpdateRange(base, end - base);
      opacity.needsUpdate = true;
    },
  };
}

export function makeSatellites(id, planetRadius) {
  const { mu, starlink, starmind } = SHELLS[id];
  const group = new THREE.Group();
  group.visible = false;
  const axis = new THREE.Vector3();
  const inverse = new THREE.Quaternion();
  const sunlight = new THREE.Vector3();
  const viewport = new THREE.Vector2();
  const visibility = { value: 0 };
  const uniforms = { sunlight: { value: sunlight }, viewport: { value: viewport }, visibility };
  const links = makeShell({ base: 48, limit: 2000, altitude: starlink, mu, planetRadius, uniforms });
  const minds = makeShell({ limit: 500, altitude: starmind, mu, planetRadius, uniforms, starmind: true });
  group.add(links.mesh, minds.mesh);
  return {
    group,
    radius: planetRadius + starmind,
    update(body, presence, w, h, pixels, time, dt) {
      viewport.set(w, h);
      visibility.value = THREE.MathUtils.smoothstep(pixels, 28, 72);
      // Use the planet's north pole and cancel the turn of its surface.
      axis.copy(NORTH).applyQuaternion(body.group.quaternion);
      group.quaternion.setFromUnitVectors(NORTH, axis).premultiply(body.inverse);
      sunlight.copy(body.material.uniforms.sunlight.value).applyQuaternion(inverse.copy(group.quaternion).invert());
      const seconds = performance.timeOrigin / 1000 + time;
      links.update(presence?.viewers, seconds, dt);
      minds.update(presence?.agents, seconds, dt);
    },
  };
}
